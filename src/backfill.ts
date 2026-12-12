import { Clock, Effect, Predicate } from 'effect'

import { callShopEffect } from './adapter.js'
import { kvDelete, kvGetJson, kvList, positiveInteger, progressSaver, reportOrLog, runFleet } from './fleet/effect.js'
import { offlineId, shopFromOfflineId } from './shop.js'
import { DEFAULT_LOCATION_HINT, LEGACY_OFFLINE_PREFIX } from './types.js'
import type { KVNamespaceLike, ShopSessionsNamespace } from './types.js'

export type MigrateLegacySessionsOptions = {
  /** The KV namespace holding the legacy `offline_<shop>` sessions. The cursor is kept here too. */
  kv: KVNamespaceLike
  namespace: ShopSessionsNamespace
  /** Must match the adapter's. */
  locationHint?: string
  cursorKey?: string
  /** Shops attempted per run (default 200). */
  maxShops?: number
  /** Wall-clock budget per run, checked between list pages (default 5 min). */
  budgetMs?: number
  /** Concurrent importLegacy calls (default 4). */
  concurrency?: number
  /** Must match the Durable Object's setting, or its `*.myshopify.io` keys are deleted as unroutable. */
  allowMyshopifyIo?: boolean
  now?: () => number
  /** Receives a non-secret error when most of a run's shops could not be imported (invalid or error). */
  report?: (error: Error) => void
}

export type MigrateLegacySessionsResult = {
  attempted: number
  /** importLegacy statuses, plus `invalid` for unroutable keys and `error` for calls that threw. */
  outcomes: Record<string, number>
  /** A pass that began at the start of the keyspace found no `offline_` keys left. */
  done: boolean
}

export const DEFAULT_BACKFILL_CURSOR_KEY = 'shop-sessions:backfill-cursor'

const KV_LIST_LIMIT = 1000
const REPORT_MIN_ATTEMPTS = 10
const REPORT_RATIO = 0.8
/** Minimum gap between mid-run cursor writes (KV allows ~1/s per key). */
const CURSOR_WRITE_INTERVAL = 2000

/** Persisted between runs while a pass is unfinished. */
type PassState = { cursor?: string; startedFresh: boolean; sawKeys: boolean }

/**
 * Imports legacy KV sessions into their shops' Durable Objects, a bounded slice per run (meant for a cron
 * trigger). Each import deletes the shop's KV keys unless the shop is still on a live legacy token, so the
 * remaining `offline_` keys are the work left.
 */
export function migrateLegacySessions(options: MigrateLegacySessionsOptions): Promise<MigrateLegacySessionsResult> {
  return runFleet(migrate(options), options?.now)
}

const migrate = Effect.fnUntraced(function* (options: MigrateLegacySessionsOptions) {
  const { kv, namespace } = options
  if (!kv || !namespace) {
    return yield* Effect.die(new TypeError('migrateLegacySessions: options.kv and options.namespace are required'))
  }
  const locationHint = options.locationHint ?? DEFAULT_LOCATION_HINT
  const cursorKey = options.cursorKey ?? DEFAULT_BACKFILL_CURSOR_KEY
  const maxShops = yield* positiveInteger(options.maxShops, 200, 'migrateLegacySessions: maxShops')
  const concurrency = yield* positiveInteger(options.concurrency, 4, 'migrateLegacySessions: concurrency')
  const budgetMs = options.budgetMs ?? 300_000
  if (typeof budgetMs !== 'number' || !(budgetMs >= 0)) {
    return yield* Effect.die(new TypeError('migrateLegacySessions: budgetMs must be a non-negative number'))
  }
  const shopOptions = { allowMyshopifyIo: options.allowMyshopifyIo === true }

  const start = yield* Clock.currentTimeMillis
  const outcomes: MigrateLegacySessionsResult['outcomes'] = {
    imported: 0,
    already_present: 0,
    none: 0,
    invalid: 0,
    error: 0,
  }
  const count = (outcome: string) => {
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
  }

  /** Never fails: an unroutable key is deleted and counted `invalid`, anything that fails counts as `error`. */
  const migrateKey = (name: string) =>
    Effect.gen(function* () {
      const shop = shopFromOfflineId(name, shopOptions)
      // Objects read `offline_<canonical shop>` only, so nothing could ever import a non-canonical key either.
      if (!shop || offlineId(shop) !== name) {
        yield* kvDelete(kv, name)
        count('invalid')
        return
      }
      const { status } = yield* callShopEffect(namespace, shop, locationHint, (stub) => stub.importLegacy({ shop }))
      count(status)
    }).pipe(Effect.catchCause(() => Effect.sync(() => count('error'))))

  const state = yield* loadPassState(kv, cursorKey)
  let attempted = 0
  let pages = 0
  let done = false
  let completed = false
  let dirty = false
  const save = progressSaver(kv, cursorKey, CURSOR_WRITE_INTERVAL)
  const saveCursor = Effect.fnUntraced(function* (final: boolean) {
    if (yield* save(JSON.stringify(state), final)) {
      dirty = false
    }
  })
  while (attempted < maxShops) {
    if (pages > 0 && (yield* Clock.currentTimeMillis) - start >= budgetMs) {
      break
    }
    const page = yield* kvList(kv, {
      prefix: LEGACY_OFFLINE_PREFIX,
      limit: Math.min(KV_LIST_LIMIT, maxShops - attempted),
      cursor: state.cursor,
    })
    pages++
    const names = page.keys.map((key) => key.name)
    if (names.length > 0) {
      state.sawKeys = true
    }
    yield* Effect.forEach(names, migrateKey, { concurrency, discard: true })
    attempted += names.length

    if (page.list_complete) {
      // Shops still on a legacy token stay listed, so with migration off this waits for migration.
      done = state.startedFresh && !state.sawKeys
      completed = true
      yield* kvDelete(kv, cursorKey)
      break
    }
    if (!page.cursor) {
      return yield* Effect.die(new Error('migrateLegacySessions: KV list returned no cursor for an incomplete listing'))
    }
    state.cursor = page.cursor
    dirty = true
    yield* saveCursor(false)
  }
  if (!completed && dirty) {
    yield* saveCursor(true)
  }

  // The statuses that mean a shop's session could not be imported; `none` (nothing usable) is an ordinary answer.
  const failed = (outcomes['invalid'] ?? 0) + (outcomes['error'] ?? 0)
  if (attempted >= REPORT_MIN_ATTEMPTS && failed >= REPORT_RATIO * attempted) {
    const error = new Error(
      `migrateLegacySessions: ${failed} of ${attempted} shops were not imported (invalid or error)`,
    )
    yield* reportOrLog(options.report, error)
  }

  return { attempted, outcomes, done } satisfies MigrateLegacySessionsResult
})

/** The pass in progress, or a fresh one. An unreadable cursor starts a fresh pass: that only repeats idempotent imports. */
const loadPassState = (kv: KVNamespaceLike, key: string): Effect.Effect<PassState> =>
  kvGetJson(kv, key).pipe(
    Effect.orElseSucceed(() => undefined),
    Effect.map((stored): PassState => {
      if (Predicate.isObject(stored) && Predicate.isString(stored['cursor']) && stored['cursor'] !== '') {
        // Unless the state proves this pass began at the start and saw nothing, it can't vouch for an empty keyspace.
        return {
          cursor: stored['cursor'],
          startedFresh: stored['startedFresh'] === true,
          sawKeys: stored['sawKeys'] !== false,
        }
      }
      return { startedFresh: true, sawKeys: false }
    }),
  )
