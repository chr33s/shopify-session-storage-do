// Per-instance state and the helpers every core module shares (DESIGN.md §5).
//
// `version` moves on every token replacement and every delete; work spanning a non-storage await (crypto, a token
// call, KV) captures it first and discards its result if it moved. Registry markers and alarms written after such an
// await are checked against the record again in a critical section.

import { Cause, Clock, Context, Effect, Fiber, FiberHandle, Layer, Option, Predicate } from 'effect'

import { causeOf } from '../errors.js'
import type { KvError, StorageError } from '../errors.js'
import { Background } from '../services/background.js'
import { Keyring, fingerprint } from '../services/keyring.js'
import { LegacyStore, Registry } from '../services/kv.js'
import { RecordStore } from '../services/record-store.js'
import type { CriticalTx } from '../services/record-store.js'
import { Reporter } from '../services/reporter.js'
import { ShopConfig } from '../services/shop-config.js'
import { AppTokens } from '../services/tokens.js'
import type {
  AlarmErrors,
  GetSessionResult,
  ImportLegacyResult,
  ReportContext,
  Sealed,
  SealedField,
  ShopRecord,
  TokenCallResult,
} from '../types.js'
import { MIN_ALARM_DELAY, QUARANTINE_GC, cacheQuarantineSince, nextAlarmAt, strip } from './record.js'
import type { Alternate } from './record.js'

export type CallStatus = 'success' | 'terminal' | 'failed' | 'discarded' | 'skipped' | 'unreadable' | 'joined'

export type MintFailureKind = 'terminal' | 'transient' | 'shop_unavailable' | 'configuration'
export type MintFailure = { kind: MintFailureKind; code: string }

/** `answer`: the stored app token, or after a transient primary-mode failure the still-valid cache. */
export type MintResult = { status: CallStatus; answer?: GetSessionResult; failure?: MintFailure }

/** A single flight: the first caller starts the work in it, later ones join the fiber it holds. */
export type Flight<A> = FiberHandle.FiberHandle<A, StorageError | KvError>

export type Flights = {
  readonly tokenCall: Flight<CallStatus>
  readonly importing: Flight<ImportLegacyResult>
  /**
   * Separate from `tokenCall`: a mint presents no refresh token, so Shopify's rotation rules don't serialise it with
   * refreshes, and chain callers never wait on it.
   */
  readonly minting: Flight<MintResult>
}

/** The fiber a flight is running, if any. */
export function running<A>(flight: Flight<A>): Fiber.Fiber<A, StorageError | KvError> | undefined {
  return Predicate.isTagged(flight.state, 'Open') ? flight.state.fiber : undefined
}

/** Mutable in-memory state of one Durable Object instance. Only touched from the instance's own fibers. */
export class InstanceState {
  version = 0
  /** The alarm error state last read or written, for when storage is what failed. */
  alarmErrors: AlarmErrors | undefined
  /** The alternate-sealed copy of the refresh token this instance last made current from an exchange. */
  lastExchanged: Alternate | undefined
  /** No mint before this (ms epoch) after a transient failure. In memory: a lost hold costs one mint. */
  mintBackoffUntil = 0
  /** `kind:code` of the last transient mint failure reported, so a repeat is only logged. */
  mintReported: string | undefined
  /** Cleared by a success; what a held primary-mode `invalidateAndRefresh` reports. */
  mintFailure: MintFailure | undefined

  constructor(
    /** The instance clock, readable inside synchronous critical sections. */
    readonly now: () => number,
    readonly flights: Flights,
  ) {}

  /** Clears per-install in-memory state when storage is wiped, and bumps `version` to invalidate in-flight work. */
  reset(): void {
    this.version++
    this.alarmErrors = undefined
    this.lastExchanged = undefined
    this.mintBackoffUntil = 0
    this.mintReported = undefined
    this.mintFailure = undefined
  }
}

export class Instance extends Context.Service<Instance, InstanceState>()(
  '@chr33s/shopify-session-storage-do/Instance',
) {
  static readonly layer: Layer.Layer<Instance> = Layer.effect(
    Instance,
    Effect.gen(function* () {
      const clock = yield* Clock.Clock
      const flights: Flights = {
        tokenCall: yield* FiberHandle.make<CallStatus, StorageError | KvError>(),
        importing: yield* FiberHandle.make<ImportLegacyResult, StorageError | KvError>(),
        minting: yield* FiberHandle.make<MintResult, StorageError | KvError>(),
      }
      return new InstanceState(() => clock.currentTimeMillisUnsafe(), flights)
    }),
  )
}

/** The request's CALLER_WAIT deadline (monotonic ms), set by its first wait; later waits draw on what is left. */
export type Budget = { until?: number }

/** `version` is the one the record was read under. */
export type View = { record?: ShopRecord; token?: string; unreadable: boolean; version: number }

/** Primary mode needs both the setting and a key to mint with (DESIGN.md §6.11). */
export const appTokensFor = Effect.gen(function* () {
  const config = yield* ShopConfig
  const appTokens = yield* Effect.serviceOption(AppTokens)
  return { appTokens, primary: config.appTokenMode === 'primary' && Option.isSome(appTokens) }
})

// ---------------------------------------------------------------------------
// Sealing

const aad = (shop: string, field: SealedField): string => `${shop}|${field}`

export const seal = Effect.fnUntraced(function* (plaintext: string, field: SealedField) {
  const { shop } = yield* ShopConfig
  const keyring = yield* Keyring
  return yield* keyring.seal(plaintext, aad(shop, field))
})

export const open = Effect.fnUntraced(function* (sealed: Sealed, field: SealedField) {
  const { shop } = yield* ShopConfig
  const keyring = yield* Keyring
  return yield* keyring.open(sealed, aad(shop, field))
})

export const sealToken = Effect.fnUntraced(function* (accessToken: string) {
  return { token: yield* seal(accessToken, 'token'), tokenFp: yield* fingerprint(accessToken) }
})

// ---------------------------------------------------------------------------
// Reading

export const reportUnreadable = Effect.gen(function* () {
  const reporter = yield* Reporter
  yield* reporter.reportOnce(
    'unreadable',
    'unreadable',
    'open_failed',
    'Stored session cannot be decrypted with the keyring',
  )
})

/** The record with its current token opened, re-read if a token replacement raced the decryption. */
export const load = Effect.gen(function* () {
  const state = yield* Instance
  const store = yield* RecordStore
  for (let attempt = 0; ; attempt++) {
    const version = state.version
    const record = yield* store.read
    if (!record) {
      return { unreadable: false, version } satisfies View
    }
    const token = record.token ? yield* open(record.token, 'token') : undefined
    const refreshReadable = record.refresh ? (yield* open(record.refresh, 'refresh')) !== undefined : true
    if (state.version !== version && attempt < 2) {
      continue
    }
    const unreadable = (record.token !== undefined && token === undefined) || !refreshReadable
    if (unreadable) {
      yield* reportUnreadable
    }
    return { record, token: unreadable ? undefined : token, unreadable, version } satisfies View
  }
})

// ---------------------------------------------------------------------------
// Scheduling (inside critical sections)

export type ScheduleOptions = { now: number; credFp: string; migrateLegacy: boolean; unreadable: boolean }

export const scheduleOptions = (
  config: ShopConfig['Service'],
  state: InstanceState,
  unreadable: boolean,
): ScheduleOptions => ({
  now: state.now(),
  credFp: config.credFp,
  migrateLegacy: config.migrateLegacy(),
  unreadable,
})

/** The chain's next alarm for `record`, or none. */
export function scheduleAlarm(tx: CriticalTx, at: number | null): void {
  if (at === null) {
    tx.deleteAlarm()
  } else {
    tx.setAlarm(at)
  }
}

export function chainAlarmAt(
  config: ShopConfig['Service'],
  state: InstanceState,
  record: ShopRecord,
  unreadable: boolean,
): number | null {
  return nextAlarmAt(record, scheduleOptions(config, state, unreadable))
}

/** A record outside the chain wakes only for its quarantine GC (see cacheQuarantineSince). */
export function scheduleCacheAlarm(
  tx: CriticalTx,
  state: InstanceState,
  record: ShopRecord,
  primary: boolean,
  options?: { readonly optional?: boolean },
): void {
  const since = cacheQuarantineSince(record, primary)
  if (since === undefined) {
    tx.deleteAlarm(options)
  } else {
    tx.setAlarm(Math.max(since + QUARANTINE_GC, state.now() + MIN_ALARM_DELAY), options)
  }
}

export function mergeScope(tx: CriticalTx, record: ShopRecord, scope: string | undefined): void {
  if (scope !== undefined && scope !== record.scope) {
    tx.put({ ...record, scope })
  }
}

/** Self-heal: every answered record has an alarm unless its schedule is empty. */
export const ensureAlarm = Effect.fnUntraced(function* (view: View) {
  const config = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  yield* store.critical(
    (tx) => {
      if (tx.alarmAt !== null) {
        return
      }
      // Not after a destroy or a token replacement since the read: they set (or cleared) the alarm themselves.
      const record = tx.get()
      if (!record || state.version !== view.version) {
        return
      }
      const at = chainAlarmAt(config, state, record, view.unreadable)
      if (at !== null) {
        tx.setAlarm(at)
      }
    },
    { alarm: true },
  )
})

// ---------------------------------------------------------------------------
// Registry marker and legacy keys

/** Puts the marker of a record just created, then takes it back if a destroy removed the record meanwhile. */
export const writeMarker = Effect.fnUntraced(function* (since: number) {
  const registry = yield* Registry
  const store = yield* RecordStore
  yield* registry.putMarker(since)
  if ((yield* store.critical((tx) => tx.get())) === undefined) {
    yield* registry.deleteMarker
  }
})

export const deleteLegacyKeys = Effect.gen(function* () {
  const legacy = yield* LegacyStore
  yield* legacy.deleteKeys
})

// ---------------------------------------------------------------------------
// Reporting

export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

/**
 * Recovers from every failure and defect with `f`, but lets an interrupt through unchanged (with its original
 * interruptors): being interrupted is not an error to recover from or report.
 */
export const catchUnlessInterrupted =
  <E, B, E2, R2>(f: (cause: Cause.Cause<E>) => Effect.Effect<B, E2, R2>) =>
  <A, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | B, E2, R | R2> =>
    Effect.catchCause(self, (cause) =>
      Cause.hasInterruptsOnly(cause)
        ? // The same interrupts, now typed as holding no failure.
          Effect.failCause(Cause.fromReasons(cause.reasons.filter(Cause.isInterruptReason)))
        : f(cause),
    )

/** Reports an unexpected failure of best-effort work, which then counts as done. */
export const logErrors =
  (op: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | undefined, never, R | ShopConfig | Reporter> =>
    effect.pipe(
      catchUnlessInterrupted((cause) =>
        Effect.gen(function* () {
          const { shop } = yield* ShopConfig
          const reporter = yield* Reporter
          const code = errorName(causeOf(Cause.squash(cause)))
          yield* reporter.emit('Unexpected error', { shop, op, kind: 'error', code })
          return undefined
        }),
      ),
    )

export function resultContext(
  shop: string,
  op: string,
  kind: string,
  code: string,
  result: TokenCallResult | undefined,
  count?: number,
): ReportContext {
  const status = result && result.outcome !== 'success' ? result.status : undefined
  return strip({ shop, op, kind, code, status, requestId: result?.requestId, count })
}

// ---------------------------------------------------------------------------
// Single flights and the caller's wait

/**
 * The flight's running fiber, or `run` started in it (kept alive with `ctx.waitUntil`, so a caller that stops waiting
 * doesn't cancel it). A failure reaches every caller; with an `op` it is also reported, as best-effort background work.
 */
export const startFlight = <A, R>(
  flight: Flight<A>,
  op: string | undefined,
  run: Effect.Effect<A, StorageError | KvError, R>,
): Effect.Effect<
  { fiber: Fiber.Fiber<A, StorageError | KvError>; joined: boolean },
  never,
  R | Background | ShopConfig | Reporter
> =>
  Effect.gen(function* () {
    const background = yield* Background
    const reported =
      op === undefined ? run : run.pipe(Effect.tapCause((cause) => logErrors(op)(Effect.failCause(cause))))
    const fork = yield* FiberHandle.runtime(flight)<R | Background | ShopConfig | Reporter>()
    // Checked and started in one synchronous step, so no other fiber can start or finish the flight in between: a
    // caller either joins the running flight or starts the only one. (A closed handle hands back an interrupted fiber.)
    return yield* Effect.sync(() => {
      const current = running(flight)
      if (current) {
        return { fiber: current, joined: true }
      }
      return { fiber: fork(background.keepAlive(reported)), joined: false }
    })
  })

/** Joins or starts the flight (see startFlight) and waits for it. `joined` tells a joiner apart from the starter. */
export const single = <A, R>(
  flight: Flight<A>,
  op: string | undefined,
  run: Effect.Effect<A, StorageError | KvError, R>,
): Effect.Effect<{ value: A; joined: boolean }, StorageError | KvError, R | Background | ShopConfig | Reporter> =>
  Effect.gen(function* () {
    const { fiber, joined } = yield* startFlight(flight, op, run)
    return { value: yield* Fiber.join(fiber), joined }
  })

/** Waits for `effect`, but no longer than the request's budget allows. `undefined` on timeout or failure. */
export const waitBounded = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  budget: Budget,
): Effect.Effect<A | undefined, never, R | ShopConfig> =>
  Effect.gen(function* () {
    const { callerWaitMs } = yield* ShopConfig
    const now = Number((yield* Clock.monotonicTimeNanos) / 1_000_000n)
    const until = (budget.until ??= now + callerWaitMs)
    return yield* effect.pipe(
      Effect.timeoutOption(Math.max(0, until - now)),
      Effect.map(Option.getOrUndefined),
      catchUnlessInterrupted(() => Effect.undefined),
    )
  })
