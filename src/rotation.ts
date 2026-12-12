// Keyring and client-secret rotation (spec.secret-rotation.md). Operators put the secrets; this verifies each deploy
// against a pre-deploy snapshot and waits for approval before every irreversible step. No step output or event
// carries a secret. Platform-free: `./workflow` supplies the step and the fatal error type.

import { Effect, Logger, Schema } from 'effect'

import { shopCalls } from './adapter.js'
import type { KvError } from './errors.js'
import { FLEET_LOGGERS, kvDelete, kvGetJson, kvList, kvPut, originalError } from './fleet/effect.js'
import type { RpcError } from './fleet/effect.js'
import { rolloverShopsEffect } from './rollover.js'
import type { RolloverPass, RolloverShopsResult } from './rollover.js'
import { canonicalShop } from './shop.js'
import { DEFAULT_REGISTRY_PREFIX, LEGACY_OFFLINE_PREFIX } from './types.js'
import type { KVNamespaceLike, RolloverResult, ShopSessionStatus, ShopSessionsNamespace } from './types.js'

export type RotationKind = 'keyring' | 'api-secret'

export type RotationParams = {
  kind: RotationKind
  /** A live, non-legacy shop (`describe` answers `state: 'ok'`) used to verify each deploy. */
  canaryShop: string
  /** api-secret only: `stopAfter` for each staged pass, strictly increasing (default [10, 200]); a full pass follows. */
  stages?: Array<number>
}

/** A shop a rotation could not bring onto the new key or secret. No secrets. */
export type RotationStraggler = { shop: string; state: string; status?: string }

export type KeyringRotationResult = {
  kind: 'keyring'
  newKid: string
  /** The kids the operator removed: every kid live before the rotation. */
  dropKids: Array<string>
  /** Shops still on a dropped key when the drop was approved (listed up to 1000). */
  stragglers: { total: number; listed: Array<RotationStraggler> }
}

export type ApiSecretRotationResult = {
  kind: 'api-secret'
  stragglers: {
    /** Each shop the final pass left on the old secret, with its latest answer (at most 1000). */
    unrolled: RolloverPass['unrolled']
    /** Exact count of registry shops on pre-cutoff credentials or undescribable (shops with no record excluded). */
    notRolled: number
    /** `offline_*` sessions remain in the legacy KV: shops outside the registry, on legacy tokens. */
    unimportedLegacy: boolean
  }
}

export type RotationResult = KeyringRotationResult | ApiSecretRotationResult

/** A step's retry policy, in the Workflows shape. */
export type RotationStepConfig = {
  retries?: { limit: number; delay: string | number; backoff?: 'constant' | 'linear' | 'exponential' }
  timeout?: string | number
}

/** The parts of a Workflows `step` the rotation uses. Outputs are plain JSON. */
export type RotationStep = {
  do<T>(name: string, config: RotationStepConfig, callback: () => Promise<T>): Promise<T>
  sleep(name: string, duration: string): Promise<void>
  // The event itself is never read: only that it arrived.
  // oxlint-disable-next-line quality/no-unknown-returns
  waitForEvent(name: string, options: { type: string; timeout: string }): Promise<unknown>
}

export type RotationDeps = {
  /** The Workflow instance id: it holds the lock. */
  instanceId: string
  /** The registry KV (the Durable Object's `registry`). The lock, request and pass state are kept here too. */
  kv: KVNamespaceLike
  namespace: ShopSessionsNamespace
  /** Must match the Durable Object's registry prefix. */
  registryPrefix?: string
  /** Must match the adapter's. */
  locationHint?: string
  /** Must match the Durable Object's setting. */
  allowMyshopifyIo?: boolean
  /** The legacy KVSessionStorage namespace, if the app still has one: `offline_*` keys there block a quiet revoke. */
  legacyKv?: KVNamespaceLike
  /** The error that fails the instance at once, without retries (`NonRetryableError` in workerd). */
  fatal: (message: string) => Error
  /** Receives a non-secret error when a pass halts or a request is invalid. */
  report?: (error: Error) => void
  /**
   * How long old keys are kept before the census (default '90 days': keepalive reseals live shops within 30,
   * quarantines are wiped within 90). Shorten only for a staging rehearsal.
   */
  keyringRetention?: string
}

const RETRY: RotationStepConfig = { retries: { limit: 5, delay: '30 seconds', backoff: 'exponential' } }
const DEFAULT_STAGES = [10, 200]
/** Keeps (MAX_STAGES + 1) passes × MAX_RUNS near 3,000 steps, under the Workflows 10,000-step instance limit. */
const MAX_STAGES = 5
const MAX_LISTED = 1000
/** At ~500 shops per run, a pass covers about 250k shops before giving up. */
const MAX_RUNS = 500
const CENSUS_PAGE = 200
/** KV's largest list page. */
const KV_LIST_LIMIT = 1000
const RESEAL_BATCH = 50
const CONCURRENCY = 8
/** KV is last-writer-wins and takes ~60 s to propagate: after this, racing rotations read back the one winning write. */
const LOCK_SETTLE = '2 minutes'

/** KV keys a rotation of `kind` owns. The cron's rollover keys are never touched. */
export function rotationKeys(kind: RotationKind) {
  return {
    lock: `shop-sessions:rotation:${kind}:lock`,
    requestKey: `shop-sessions:rotation:${kind}:request`,
    stateKey: `shop-sessions:rotation:${kind}:state`,
  }
}

/** A failure no retry can fix: the instance fails at once (`deps.fatal`, `NonRetryableError` in workerd). */
class RotationFatal extends Schema.TaggedError<RotationFatal, { readonly brand: unique symbol }>()('RotationFatal', {
  message: Schema.String,
}) {}

/** A failure a step retry may fix (a deploy still propagating). */
class RotationRetry extends Schema.TaggedError<RotationRetry, { readonly brand: unique symbol }>()('RotationRetry', {
  message: Schema.String,
}) {}

/** A Workflows step call rejected; `cause` is what it rejected with (already the error the step settled on). */
class StepError extends Schema.TaggedError<StepError, { readonly brand: unique symbol }>()('StepError', {
  cause: Schema.Defect(),
}) {}

type StepFailure = RotationFatal | RotationRetry | KvError | RpcError

const fatal = (message: string) => new RotationFatal({ message })
const retry = (message: string) => new RotationRetry({ message })

const isFatal = Schema.is(RotationFatal)
const isRetry = Schema.is(RotationRetry)
const isStepError = Schema.is(StepError)

/** The error a step callback or the flow rejects with, as the Workflows engine (or the caller) has always seen it. */
function settled(error: unknown, deps: RotationDeps) {
  if (isFatal(error)) {
    return deps.fatal(error.message)
  }
  if (isRetry(error)) {
    return new Error(error.message)
  }
  return isStepError(error) ? error.cause : originalError(error)
}

/** spec.secret-rotation.md, "Keyring flow" and "API-secret flow". */
export function runRotation(params: RotationParams, step: RotationStep, deps: RotationDeps): Promise<RotationResult> {
  return Effect.runPromise(rotation(params, step, deps)).catch((error: unknown) => {
    throw settled(error, deps)
  })
}

const rotation = Effect.fnUntraced(function* (params: RotationParams, step: RotationStep, deps: RotationDeps) {
  if (params?.kind !== 'keyring' && params?.kind !== 'api-secret') {
    return yield* fatal(`rotation: kind must be 'keyring' or 'api-secret'`)
  }
  if (typeof params.canaryShop !== 'string' || params.canaryShop === '') {
    return yield* fatal('rotation: canaryShop is required')
  }
  const canaryShop = canonicalShop(params.canaryShop, { allowMyshopifyIo: deps.allowMyshopifyIo === true })
  if (canaryShop === undefined) {
    return yield* fatal(`rotation: canaryShop is not a valid shop domain: ${params.canaryShop}`)
  }
  const stages = params.kind === 'api-secret' ? yield* validStages(params.stages) : []
  const flow = makeRotation({ ...params, canaryShop }, step, deps)
  return params.kind === 'keyring' ? yield* flow.run(flow.keyring) : yield* flow.run(flow.apiSecret(stages))
})

function validStages(stages: Array<number> | undefined): Effect.Effect<Array<number>, RotationFatal> {
  const list = stages ?? DEFAULT_STAGES
  const ok =
    Array.isArray(list) && list.every((n, i) => Number.isInteger(n) && n > 0 && (i === 0 || n > (list[i - 1] ?? 0)))
  if (!ok) {
    return Effect.fail(fatal('rotation: stages must be strictly increasing positive integers'))
  }
  if (list.length > MAX_STAGES) {
    return Effect.fail(fatal(`rotation: at most ${MAX_STAGES} stages (the full pass is added)`))
  }
  return Effect.succeed(list)
}

type Before = { kids: ReadonlyArray<string>; credFp: string }

function makeRotation(params: RotationParams, step: RotationStep, deps: RotationDeps) {
  const shops = shopCalls({
    namespace: deps.namespace,
    ...(deps.locationHint !== undefined && { locationHint: deps.locationHint }),
    ...(deps.allowMyshopifyIo !== undefined && { allowMyshopifyIo: deps.allowMyshopifyIo }),
  })
  const keys = rotationKeys(params.kind)
  const prefix = deps.registryPrefix ?? DEFAULT_REGISTRY_PREFIX
  const { kv } = deps
  let before: Before = { kids: [], credFp: '' }

  // ── Workflows steps ──────────────────────────────────────────────────────

  /** One durable step: `program` runs inside it, and its failure is what the step retries (or fails at once on). */
  const stepDo = <T>(name: string, config: RotationStepConfig, program: Effect.Effect<T, StepFailure>) =>
    Effect.tryPromise({
      try: () =>
        step.do(name, config, () =>
          Effect.runPromise(Effect.provideService(program, Logger.CurrentLoggers, FLEET_LOGGERS)).catch(
            (error: unknown) => {
              throw settled(error, deps)
            },
          ),
        ),
      catch: (cause) => new StepError({ cause }),
    })

  const sleep = (name: string, duration: string) =>
    Effect.tryPromise({ try: () => step.sleep(name, duration), catch: (cause) => new StepError({ cause }) })

  const waitForEvent = (name: string, options: { type: string; timeout: string }) =>
    Effect.tryPromise({ try: () => step.waitForEvent(name, options), catch: (cause) => new StepError({ cause }) })

  // ── Shops ────────────────────────────────────────────────────────────────

  // Straight to the objects: going through the Promise adapter would start a runtime per call inside this one.
  const describe = (shop: string): Effect.Effect<ShopSessionStatus, RpcError> => shops.describe(shop)

  const rolloverShop = (shop: string, obtainedBefore: Date): Effect.Effect<RolloverResult, RpcError> =>
    shops.rollover(shop, { obtainedBefore })

  /** Fails retryably on a transient failure, fatally on anything a retry can't fix. */
  const rollCanary = Effect.gen(function* () {
    const r = yield* rolloverShop(params.canaryShop, new Date())
    if (r.status === 'rolled' || r.status === 'current') {
      return
    }
    if (r.status === 'failed' && r.kind === 'transient') {
      return yield* retry(`canary: transient ${r.code}`)
    }
    const detail = r.status === 'failed' ? ` (${r.kind} ${r.code})` : ''
    return yield* fatal(`canary answered ${r.status}${detail}: check the secret, or pick a live, non-legacy shop`)
  })

  /**
   * A failed flow leaves the lock: delete it by hand after investigating. KV has no compare-and-set, so the lock is
   * read back after LOCK_SETTLE; the loser of a race fails before touching anything.
   */
  const run = <T extends RotationResult>(flow: Effect.Effect<T, StepError | RotationFatal>) =>
    Effect.gen(function* () {
      const { instanceId } = deps
      const { lock } = keys
      yield* stepDo(
        'lock',
        RETRY,
        Effect.gen(function* () {
          const holder = yield* kvGetJson(kv, lock)
          if (holder !== null && holder !== instanceId) {
            return yield* fatal(`rotation ${String(holder)} holds ${lock}`)
          }
          yield* kvPut(kv, lock, JSON.stringify(instanceId))
        }),
      )
      yield* sleep('lock-settle', LOCK_SETTLE)
      yield* stepDo(
        'lock-verify',
        RETRY,
        Effect.gen(function* () {
          const holder = yield* kvGetJson(kv, lock)
          if (holder !== instanceId) {
            return yield* fatal(`rotation ${String(holder)} took ${lock} at the same time`)
          }
        }),
      )
      before = yield* stepDo(
        'before',
        RETRY,
        Effect.gen(function* () {
          const s = yield* describe(params.canaryShop)
          if (s.state !== 'ok') {
            return yield* fatal(`canary is ${s.state}: pick a live, non-legacy shop`)
          }
          return { kids: s.keyring.kids, credFp: s.credentials.credFp } satisfies Before
        }),
      )
      const result = yield* flow
      yield* stepDo(
        'unlock',
        RETRY,
        Effect.gen(function* () {
          // Never another rotation's lock (one an operator cleared and reused by hand).
          if ((yield* kvGetJson(kv, lock)) === instanceId) {
            yield* kvDelete(kv, lock)
          }
        }),
      )
      return result
    })

  // ── Keyring ──────────────────────────────────────────────────────────────

  const keyring = Effect.gen(function* () {
    const canary = params.canaryShop
    const dropKids = before.kids
    yield* waitForEvent('keyring-deployed', { type: 'keyring-deployed', timeout: '7 days' })

    const newKid = yield* stepDo(
      'verify-keyring',
      RETRY,
      Effect.gen(function* () {
        const kids = (yield* describe(canary)).keyring.kids
        // May still be propagating: retryable.
        if (same(kids, dropKids)) {
          return yield* retry('keyring unchanged since the snapshot')
        }
        const [first] = kids
        if (first === undefined || dropKids.includes(first) || !same(kids.slice(1), dropKids)) {
          return yield* fatal(
            `expected [new, ${dropKids.join(', ')}], live is [${kids.join(', ')}]: put new,old as one value`,
          )
        }
        return first
      }),
    )

    yield* stepDo(
      'verify-canary',
      RETRY,
      Effect.gen(function* () {
        yield* rollCanary
        const s = yield* describe(canary)
        const kids = s.kids ?? []
        if (s.state !== 'ok' || kids.length === 0 || kids.some((k) => k !== newKid)) {
          return yield* fatal(`canary not resealed: state ${s.state}, kids [${kids.join(', ')}]`)
        }
      }),
    )

    yield* sleep('retain-old-keys', deps.keyringRetention ?? '90 days')

    const hits = yield* census('census', (s) => (s.kids ?? []).some((k) => k !== newKid))
    const stragglers = yield* reseal(hits)

    yield* stepDo(
      'verify-keyring-unchanged',
      RETRY,
      Effect.gen(function* () {
        const kids = (yield* describe(canary)).keyring.kids
        if (!same(kids, [newKid, ...dropKids])) {
          return yield* fatal(`keyring changed since the rotation began: [${kids.join(', ')}]; the drop list is stale`)
        }
      }),
    )

    yield* waitForEvent('approve-drop', { type: 'approve-drop', timeout: '30 days' })
    yield* waitForEvent('keyring-dropped', { type: 'keyring-dropped', timeout: '7 days' })
    yield* stepDo(
      'verify-drop',
      RETRY,
      Effect.gen(function* () {
        const s = yield* describe(canary)
        if (!s.keyring.kids.includes(newKid) || s.keyring.kids.some((k) => dropKids.includes(k))) {
          return yield* retry(`live kids [${s.keyring.kids.join(', ')}]`)
        }
        if (s.state === 'unreadable') {
          return yield* fatal('canary unreadable after the drop: put the key back')
        }
      }),
    )
    return { kind: 'keyring', newKid, dropKids: [...dropKids], stragglers } satisfies KeyringRotationResult
  })

  // ── Shopify client secret ────────────────────────────────────────────────

  const apiSecret = (stages: Array<number>) =>
    Effect.gen(function* () {
      const { legacyKv } = deps
      const canary = params.canaryShop
      const oldCredFp = before.credFp
      yield* waitForEvent('api-secret-deployed', { type: 'api-secret-deployed', timeout: '7 days' })

      yield* stepDo(
        'verify-credentials',
        RETRY,
        Effect.gen(function* () {
          const live = (yield* describe(canary)).credentials.credFp
          // Still propagating, or the secret went to another environment: retryable.
          if (live === oldCredFp) {
            return yield* retry('credentials unchanged since the snapshot')
          }
        }),
      )
      yield* stepDo('verify-canary', RETRY, rollCanary)

      // Interrupted refreshes replay with the new secret but return pairs pinned to the old one; settling before the
      // cutoff makes the pass roll them again.
      yield* sleep('settle', '10 minutes')
      const cutoff = yield* stepDo(
        'pin-cutoff',
        RETRY,
        Effect.sync(() => Date.now()),
      )
      for (const n of stages) {
        yield* runPass(`stage-${n}`, cutoff, n)
        yield* waitForEvent(`approve-after-${n}`, { type: `approve-after-${n}`, timeout: '7 days' })
      }
      const pass = yield* runPass('stage-all', cutoff)

      // `pass.unrolled` is capped at 1000; the census counts them all.
      const notRolled = (yield* census('stragglers', (s) => !rolledSince(s, cutoff))).length
      const stragglers = yield* stepDo(
        'stragglers',
        RETRY,
        Effect.gen(function* () {
          const unrolled = pass.unrolled.filter((shop) => shop.status !== 'none')
          let unimportedLegacy = false
          if (legacyKv) {
            let cursor: string | undefined
            for (;;) {
              // A full page per call: expired or deleted keys can leave many empty pages before the next live key.
              const page = yield* kvList(legacyKv, { prefix: LEGACY_OFFLINE_PREFIX, limit: KV_LIST_LIMIT, cursor })
              if (page.keys.length > 0) {
                unimportedLegacy = true
                break
              }
              if (page.list_complete) {
                break
              }
              if (!page.cursor) {
                return yield* retry('stragglers: legacy KV list returned no cursor for an incomplete listing')
              }
              cursor = page.cursor
            }
          }
          return { unrolled, notRolled, unimportedLegacy }
        }),
      )
      // Revoking kills those shops' access tokens; expiring-token shops recover on their next refresh, legacy ones don't.
      if (stragglers.notRolled > 0 || stragglers.unimportedLegacy) {
        yield* waitForEvent('ack-stragglers', { type: 'ack-stragglers', timeout: '14 days' })
      }

      yield* waitForEvent('api-secret-revoked', { type: 'api-secret-revoked', timeout: '30 days' })
      yield* stepDo(
        'verify-after-revoke',
        RETRY,
        Effect.gen(function* () {
          yield* rollCanary
          const s = yield* describe(canary)
          if (s.state !== 'ok') {
            return yield* fatal(`canary ${s.state} after the revoke`)
          }
        }),
      )
      return { kind: 'api-secret', stragglers } satisfies ApiSecretRotationResult
    })

  // ── Helpers ──────────────────────────────────────────────────────────────

  /** One rollover pass under this kind's own keys, one bounded `rolloverShops` run per step. */
  const runPass = (label: string, obtainedBefore: number, stopAfter?: number) =>
    Effect.gen(function* () {
      const { requestKey, stateKey } = keys
      const request = JSON.stringify({ obtainedBefore, ...(stopAfter !== undefined && { stopAfter }) })
      yield* stepDo(`${label}:request`, RETRY, kvPut(kv, requestKey, request))

      for (let i = 0; i < MAX_RUNS; i++) {
        const r: RolloverShopsResult = yield* stepDo(
          `${label}:run-${i}`,
          RETRY,
          rolloverShopsEffect({
            kv,
            namespace: deps.namespace,
            requestKey,
            stateKey,
            registryPrefix: prefix,
            ...(deps.locationHint !== undefined && { locationHint: deps.locationHint }),
            ...(deps.allowMyshopifyIo !== undefined && { allowMyshopifyIo: deps.allowMyshopifyIo }),
            ...(deps.report && { report: deps.report }),
          }),
        )
        switch (r.status) {
          case 'done':
          case 'paused':
            if (!r.pass) {
              return yield* fatal(`${label}: rolloverShops answered ${r.status} without a pass`)
            }
            return r.pass
          case 'running':
            break
          case 'throttled':
            yield* sleep(`${label}:backoff-${i}`, '5 minutes')
            break
          case 'halted':
            // The circuit breaker tripped (the run's output and report() say why). Fix the cause, then resume.
            yield* waitForEvent(`${label}:resume-${i}`, { type: `resume-${label}`, timeout: '7 days' })
            yield* stepDo(`${label}:rewrite-${i}`, RETRY, kvPut(kv, requestKey, request))
            break
          default:
            // idle or invalid_request: this rotation's own request is gone or malformed.
            return yield* fatal(`${label}: rolloverShops answered ${r.status}`)
        }
      }
      return yield* fatal(`${label}: not done after ${MAX_RUNS} runs`)
    })

  /**
   * Describes every registry shop (no Shopify calls). An undescribable shop is a hit with state `error` so one shop
   * can't fail the rotation; a page where every describe fails is retried.
   */
  const census = (label: string, match: (s: ShopSessionStatus) => boolean) =>
    Effect.gen(function* () {
      const hits: Array<RotationStraggler> = []
      let cursor: string | undefined
      for (let page = 0; ; page++) {
        const from = cursor
        const r = yield* stepDo(
          `${label}:page-${page}`,
          RETRY,
          Effect.gen(function* () {
            const list = yield* kvList(kv, { prefix, limit: CENSUS_PAGE, cursor: from })
            // Before the describes: a retry would only repeat them.
            if (!list.list_complete && !list.cursor) {
              return yield* retry(`${label}: KV list returned no cursor for an incomplete listing`)
            }
            const shops = list.keys.map((k) => k.name.slice(prefix.length))
            const statuses = yield* Effect.forEach(
              shops,
              (shop) =>
                describe(shop).pipe(
                  Effect.orElseSucceed((): ShopSessionStatus | RotationStraggler => ({ shop, state: 'error' })),
                ),
              { concurrency: CONCURRENCY },
            )
            const failed = statuses.filter(isError)
            if (shops.length > 0 && failed.length === shops.length) {
              return yield* retry(`${label}: every describe failed`)
            }
            return {
              hits: [
                ...statuses
                  .filter((s): s is ShopSessionStatus => !isError(s) && match(s))
                  .map((s) => ({ shop: s.shop, state: s.state })),
                ...failed,
              ],
              ...(!list.list_complete && list.cursor !== undefined && { next: list.cursor }),
            }
          }),
        )
        hits.push(...r.hits)
        if (r.next === undefined) {
          return hits
        }
        cursor = r.next
      }
    })

  /** Rolls the live hits; non-live and failed ones are stragglers. */
  const reseal = (hits: Array<RotationStraggler>) =>
    Effect.gen(function* () {
      const left = hits.filter((h) => !isLive(h))
      const live = hits.filter(isLive)
      if (live.length === 0) {
        return { total: left.length, listed: left.slice(0, MAX_LISTED) } satisfies KeyringRotationResult['stragglers']
      }
      // Pinned in its own step so a retried batch sees shops it already rolled as `current` (each refresh burns a token).
      const at = yield* stepDo(
        'reseal:pin',
        RETRY,
        Effect.sync(() => Date.now()),
      )
      for (let i = 0; i < live.length; i += RESEAL_BATCH) {
        const batch = live.slice(i, i + RESEAL_BATCH)
        const failed = yield* stepDo(
          `reseal:batch-${i / RESEAL_BATCH}`,
          RETRY,
          Effect.forEach(
            batch,
            (h) =>
              rolloverShop(h.shop, new Date(at)).pipe(
                Effect.map((r): string => r.status),
                Effect.orElseSucceed(() => 'error'),
                Effect.map((status) => ({ ...h, status })),
              ),
            { concurrency: CONCURRENCY },
          ).pipe(Effect.map((results) => results.filter((h) => h.status !== 'rolled' && h.status !== 'current'))),
        )
        left.push(...failed)
      }
      return { total: left.length, listed: left.slice(0, MAX_LISTED) } satisfies KeyringRotationResult['stragglers']
    })

  return { run, keyring, apiSecret }
}

function isLive(h: RotationStraggler): boolean {
  return h.state === 'ok' || h.state === 'failing'
}

function isError(s: ShopSessionStatus | RotationStraggler): s is RotationStraggler {
  return s.state === 'error' && !('keyring' in s)
}

/**
 * The shop holds credentials Shopify issued at or after `cutoff` (as `isCurrentPair` decides inside the object), or
 * none at all. An imported pair's time is the import's, so it never counts.
 */
function rolledSince(s: ShopSessionStatus, cutoff: number): boolean {
  if (!s.exists) {
    return true
  }
  return (
    (s.state === 'ok' || s.state === 'failing') &&
    s.source !== 'import' &&
    (s.kids?.length ?? 0) > 0 &&
    (s.pairObtainedAt ?? -Infinity) >= cutoff
  )
}

function same(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}
