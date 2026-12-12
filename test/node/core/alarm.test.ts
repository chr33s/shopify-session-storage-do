import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber } from 'effect'

import { migrateLegacySessions } from '../../../src/backfill.js'
import type { ShopRecord } from '../../../src/types.js'
import { CRED_FP, DAY, HOUR, MIN, SHOP, failure, makeHarness, success, thrown } from './fakes.js'
import type { Harness } from './fakes.js'

const transient = (retryAt: number, extra: Partial<NonNullable<ShopRecord['failures']>> = {}) => ({
  count: 1,
  kind: 'transient' as const,
  code: 'http_503',
  since: 0,
  retryAt,
  credFp: CRED_FP,
  reported: 'transient:http_503',
  ...extra,
})

/** Completes at the next read of the stored record (arm it before starting the reader). */
function nextRecordRead(h: Harness): Effect.Effect<void> {
  const read = Deferred.makeUnsafe<void>()
  h.store.beforeGet = () => {
    h.store.beforeGet = undefined
    Deferred.doneUnsafe(read, Exit.void)
  }
  return Deferred.await(read)
}

describe('alarm: expiring records', () => {
  it.effect('does nothing without a record', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.core.alarm
      expect(h.alarm.at).toBeNull()
      expect(h.marker()).toBeUndefined()
    }),
  )

  it.effect('reschedules a healthy chain for its keepalive and re-puts the registry marker', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const seeded = yield* h.seed({ pairObtainedAt: h.clock.now() - DAY })
      yield* h.core.alarm
      expect(h.tokens.calls).toEqual([])
      expect(h.alarm.at).toBe(seeded.pairObtainedAt + 30 * DAY)
      expect(h.marker()).toEqual({ value: '', metadata: { since: seeded.pairObtainedAt } })
    }),
  )

  it.effect('refreshes when the pair is 30 days old', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - 30 * DAY, expires: h.clock.now() - 29 * DAY })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))
      yield* h.core.alarm
      expect(h.stored()).toMatchObject({ token: 'access-2', refresh: 'refresh-2' })
      expect(h.alarm.at).toBe(h.clock.now() + 30 * DAY)
    }),
  )

  it.effect('refreshes when the refresh token has 30 days left', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ refreshExpires: h.clock.now() + 30 * DAY })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      yield* h.core.alarm
      expect(h.tokens.calls).toHaveLength(1)
    }),
  )

  it.effect('retries a failure when its backoff is due, backing off on the alarm schedule', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ failures: transient(h.clock.now()) })
      h.tokens.onRefresh(failure(h.clock, 'transient'))
      yield* h.core.alarm
      expect(h.store.record?.failures).toMatchObject({ count: 2, retryAt: h.clock.now() + 5 * MIN })
      expect(h.alarm.at).toBe(h.clock.now() + 5 * MIN)
      expect(h.reports).toEqual([])
    }),
  )

  it.effect('waits out a backoff that is not due, even past a keepalive', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - 40 * DAY, failures: transient(h.clock.now() + HOUR) })
      yield* h.core.alarm
      expect(h.tokens.calls).toEqual([])
      expect(h.alarm.at).toBe(h.clock.now() + HOUR)
    }),
  )

  it.effect('ignores a backoff recorded under other credentials', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ failures: transient(h.clock.now() + 6 * HOUR, { credFp: 'old-cred', kind: 'configuration' }) })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      yield* h.core.alarm
      expect(h.tokens.calls).toHaveLength(1)
      expect(h.store.record?.failures).toBeUndefined()
    }),
  )

  it.effect('joins a refresh already in flight instead of starting another', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + 10 * MIN, pairObtainedAt: h.clock.now() - 31 * DAY })
      const d = h.tokens.deferRefresh()
      // Served, with a background refresh started.
      yield* h.get()
      yield* h.tokens.waitForCalls(1)
      const read = nextRecordRead(h)
      const alarm = yield* Effect.forkChild(h.core.alarm)
      // The alarm has seen the record the refresh is replacing, which is due for its keepalive.
      yield* read
      expect(alarm.pollUnsafe()).toBeUndefined()
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-2' }))
      yield* Fiber.join(alarm)
      expect(h.tokens.calls).toHaveLength(1)
      expect(h.stored().token).toBe('access-2')
      // Scheduled from the refreshed pair, not the one it read.
      expect(h.alarm.at).toBe(h.clock.now() + 30 * DAY)
    }),
  )

  it.effect('deletes leftover legacy KV keys for non-legacy records', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      yield* h.seed()
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-1']])
      h.legacyKv!.setJson(`shop:${SHOP}`, [`offline_${SHOP}`])
      yield* h.core.alarm
      expect(h.legacyKv!.data.size).toBe(0)
    }),
  )

  it.effect('leaves no marker and no alarm when a destroy lands during its KV deletes', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      yield* h.seed({ pairObtainedAt: h.clock.now() - DAY })
      yield* Effect.promise(() => h.registry.put(`shop-session:${SHOP}`, '', { metadata: { since: 1 } }))
      const realDelete = h.legacyKv!.delete.bind(h.legacyKv!)
      let raced = false
      h.legacyKv!.delete = async (key: string) => {
        await realDelete(key)
        if (raced) {
          return
        }
        raced = true
        // The alarm's KV await lets the uninstall webhook's deleteShop in.
        expect(await run(h.core.destroy({ shop: SHOP, uninstalledAt: h.clock.now() }))).toEqual({ status: 'deleted' })
      }
      h.alarm.at = h.clock.now()
      yield* h.core.alarm
      expect({ record: h.store.record, marker: h.marker(), alarm: h.alarm.at }).toEqual({
        record: undefined,
        marker: undefined,
        alarm: null,
      })
    }),
  )

  it.effect('leaves no marker and no alarm when a destroy lands during its marker write', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      yield* h.seed()
      const realPut = h.registry.put.bind(h.registry)
      let raced = false
      h.registry.put = async (key: string, value: string, options?: { metadata?: unknown }) => {
        await realPut(key, value, options)
        if (raced) {
          return
        }
        raced = true
        expect(await run(h.core.destroy({ shop: SHOP }))).toEqual({ status: 'deleted' })
      }
      yield* h.core.alarm
      expect({ record: h.store.record, marker: h.marker(), alarm: h.alarm.at }).toEqual({
        record: undefined,
        marker: undefined,
        alarm: null,
      })
    }),
  )

  it.effect('leaves the schedule to a token replacement that lands during its KV work', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      yield* h.seed({ pairObtainedAt: h.clock.now() - DAY })
      const realPut = h.registry.put.bind(h.registry)
      let raced = false
      h.registry.put = async (key: string, value: string, options?: { metadata?: unknown }) => {
        await realPut(key, value, options)
        if (raced) {
          return
        }
        raced = true
        h.clock.advance(MIN)
        await run(
          h.core.putSession({
            shop: SHOP,
            session: {
              shop: SHOP,
              accessToken: 'x-access',
              refreshToken: 'x-refresh',
              expires: h.clock.now() + 2 * HOUR,
            },
          }),
        )
      }
      yield* h.core.alarm
      expect(h.stored().token).toBe('x-access')
      // Set by the exchange (its keepalive), not overwritten from the record the alarm read before it.
      expect(h.alarm.at).toBe(h.clock.now() + 30 * DAY)
      expect(h.alarm.sets.at(-1)).toBe(h.clock.now() + 30 * DAY)
      expect(h.marker()).toBeDefined()
    }),
  )

  it.effect('has nothing to schedule for an expiring token without a refresh token', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ refresh: null, expires: h.clock.now() + HOUR })
      h.alarm.at = h.clock.now()
      yield* h.core.alarm
      expect(h.alarm.at).toBeNull()
      expect(h.marker()).toBeDefined()
    }),
  )
})

describe('alarm: legacy records', () => {
  it.effect('leaves them alone with migration off, re-checking the switch daily and keeping the KV copy', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - DAY })
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-1']])
      yield* h.core.alarm
      expect(h.tokens.calls).toEqual([])
      expect(h.alarm.at).toBe(h.clock.now() + DAY)
      expect(h.legacyKv!.data.size).toBe(1)
    }),
  )

  it.effect('migrates 5 minutes after import once the switch is on', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true })
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - 2 * MIN })
      yield* h.core.alarm
      expect(h.tokens.calls).toEqual([])
      expect(h.alarm.at).toBe(h.clock.now() + 3 * MIN)
      h.clock.advance(3 * MIN)
      h.tokens.onMigrate(success(h.clock, { access: 'access-m' }))
      yield* h.core.alarm
      expect(h.tokens.calls).toEqual([{ kind: 'migrate', shop: SHOP, token: 'legacy-1' }])
      expect(h.store.record?.source).toBe('migrate')
    }),
  )

  it.effect('finishes an ambiguous migration even with the switch off', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: false })
      yield* h.seedLegacy({
        pairObtainedAt: h.clock.now() - DAY,
        failures: transient(h.clock.now(), { ambiguousSince: h.clock.now() - HOUR }),
      })
      h.tokens.onMigrate(success(h.clock, { access: 'access-m', expiresIn: 3600 }))
      yield* h.core.alarm
      expect(h.tokens.calls).toHaveLength(1)
      // Shopify extends a replayed migration's access token, so it dates from now, not from the first attempt.
      expect(h.store.record).toMatchObject({
        source: 'migrate',
        expires: h.clock.now() + HOUR,
        chainOriginExpires: h.clock.now() + HOUR,
      })
    }),
  )

  it.effect("lets a rejected migration's KV keys go at once, so the backfill can finish", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true, migrateLegacy: true })
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      h.legacyKv!.setJson(`offline_${SHOP}`, [
        ['shop', SHOP],
        ['accessToken', 'legacy-kv'],
      ])
      h.legacyKv!.setJson(`shop:${SHOP}`, [`offline_${SHOP}`])
      expect(yield* h.core.importLegacy({ shop: SHOP })).toEqual({ status: 'imported' })
      h.clock.advance(5 * MIN)
      h.tokens.onMigrate(failure(h.clock, 'terminal', { code: 'invalid_subject_token', status: 400 }))
      yield* h.core.alarm
      expect(h.store.record?.needsReauth?.reason).toBe('legacy_rejected')
      expect([...h.legacyKv!.data.keys()]).toEqual([])
      const namespace = {
        idFromName: (name: string) => name,
        get: () => ({ importLegacy: (input: { shop: string }) => run(h.core.importLegacy(input)) }),
      }
      const backfill = yield* Effect.promise(() =>
        migrateLegacySessions({ kv: h.legacyKv!, namespace, report: () => {} }),
      )
      expect(backfill).toMatchObject({ attempted: 0, done: true })
    }),
  )

  it.effect('deletes the KV keys of a rejected legacy token left by an earlier version', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      yield* h.seedLegacy({ needsReauth: { since: h.clock.now() - DAY, reason: 'legacy_rejected', credFp: CRED_FP } })
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-1']])
      h.legacyKv!.setJson(`shop:${SHOP}`, [`offline_${SHOP}`])
      yield* h.core.alarm
      expect(h.legacyKv!.data.size).toBe(0)
      expect(h.store.record?.needsReauth?.reason).toBe('legacy_rejected')
    }),
  )

  it.effect('backs off a failing migration on the alarm schedule', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true })
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - DAY })
      h.tokens.onMigrate(failure(h.clock, 'shop_unavailable', { code: 'http_423', status: 423 }))
      yield* h.core.alarm
      expect(h.store.record?.failures).toMatchObject({ kind: 'shop_unavailable', retryAt: h.clock.now() + 6 * HOUR })
      expect(h.alarm.at).toBe(h.clock.now() + 6 * HOUR)
    }),
  )
})

describe('alarm: quarantine', () => {
  it.effect('waits 90 days from the quarantine', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const since = h.clock.now() - DAY
      yield* h.seed({ needsReauth: { since, reason: 'refresh_rejected', credFp: CRED_FP } })
      yield* h.core.alarm
      expect(h.tokens.calls).toEqual([])
      expect(h.alarm.at).toBe(since + 90 * DAY)
    }),
  )

  it.effect('wipes the record, the marker and the legacy keys after 90 days', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      yield* h.seed({ needsReauth: { since: h.clock.now() - 90 * DAY, reason: 'refresh_rejected', credFp: CRED_FP } })
      yield* Effect.promise(() => h.registry.put(`shop-session:${SHOP}`, '', { metadata: { since: 1 } }))
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'x']])
      h.alarm.at = h.clock.now()
      // Before compatibility date 2026-02-24, deleting all storage leaves the alarm set.
      h.store.deleteAllKeepsAlarm = true
      yield* h.core.alarm
      expect(h.store.record).toBeUndefined()
      expect(h.alarm.at).toBeNull()
      expect(h.marker()).toBeUndefined()
      expect(h.legacyKv!.data.size).toBe(0)
    }),
  )

  it.effect('aborts the wipe when the marker delete fails, so the next alarm finishes it', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const since = h.clock.now() - 91 * DAY
      yield* h.seed({ needsReauth: { since, reason: 'refresh_rejected', credFp: CRED_FP } })
      yield* Effect.promise(() => h.registry.put(`shop-session:${SHOP}`, '', { metadata: { since } }))
      h.registry.failNext = { op: 'delete', error: new Error('KV DELETE failed: 503') }
      yield* h.core.alarm
      // Nothing is deleted yet, and the catch-all re-arms.
      expect(h.store.record?.needsReauth?.since).toBe(since)
      expect(h.marker()).toBeDefined()
      expect(h.alarm.at).not.toBeNull()
      h.clock.advance(h.alarm.at! - h.clock.now())
      yield* h.core.alarm
      expect(h.store.record).toBeUndefined()
      expect(h.marker()).toBeUndefined()
      expect(h.alarm.at).toBeNull()
    }),
  )

  it.effect("drops a lost call's attemptSince, so a later retry under new credentials isn't dated by it", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({
        expires: h.clock.now() + 30 * MIN,
        attemptSince: h.clock.now() - 2 * MIN,
        pairObtainedAt: h.clock.now() - HOUR,
      })
      h.tokens.onRefresh(failure(h.clock, 'terminal'))
      yield* h.core.alarm
      expect(h.store.record?.needsReauth).toBeDefined()
      expect(h.store.record?.attemptSince).toBeUndefined()
      expect((yield* h.core.describe({ shop: SHOP })).attemptPending).toBeFalsy()

      h.clock.advance(10 * DAY)
      const core = yield* h.newCore({ credFp: 'cred-fp-2' })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', refresh: 'refresh-2', expiresIn: 3600 }))
      expect(yield* core.getSession({ shop: SHOP, caller: 'library' })).toMatchObject({ status: 'ok' })
      expect(h.store.record?.expires).toBe(h.clock.now() + HOUR)
    }),
  )

  it.effect('keeps a reinstall that lands while the KV keys are being deleted', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      yield* h.seed({ needsReauth: { since: h.clock.now() - 91 * DAY, reason: 'refresh_rejected', credFp: CRED_FP } })
      const realDelete = h.legacyKv!.delete.bind(h.legacyKv!)
      let raced = false
      h.legacyKv!.delete = async (key: string) => {
        await realDelete(key)
        if (raced) {
          return
        }
        raced = true
        await run(
          h.core.putSession({
            shop: SHOP,
            session: { shop: SHOP, accessToken: 'x-access', refreshToken: 'x-refresh', expires: h.clock.now() + HOUR },
          }),
        )
      }
      yield* h.core.alarm
      expect(h.stored().token).toBe('x-access')
      expect(h.store.deleteAlls).toBe(0)
      expect(h.marker()).toBeDefined()
      expect(h.alarm.at).toBe(h.clock.now() + 30 * DAY)
    }),
  )
})

describe('alarm: unreadable records', () => {
  it.effect('skips token work, re-arms in 6 h and reports once per instance', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - 40 * DAY })
      h.keyring.unknownKids.add('kid-a')
      yield* h.core.alarm
      yield* h.core.alarm
      expect(h.tokens.calls).toEqual([])
      expect(h.alarm.at).toBe(h.clock.now() + 6 * HOUR)
      expect(h.reports.map((r) => r.context.op)).toEqual(['unreadable'])
      expect(h.marker()).toBeDefined()
    }),
  )
})

describe('alarm: catch-all', () => {
  it.effect('never throws: it re-arms with an error backoff and reports at most hourly', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed()
      h.store.beforeGet = () => {
        throw new Error('storage down')
      }
      expect(yield* h.core.alarm).toBeUndefined()
      expect(h.alarm.at).toBe(h.clock.now() + MIN)
      h.clock.advance(MIN)
      yield* h.core.alarm
      expect(h.alarm.at).toBe(h.clock.now() + 5 * MIN)
      expect(h.reports.map((r) => r.context)).toEqual([
        { shop: SHOP, op: 'alarm', kind: 'error', code: 'Error', count: 1 },
      ])
      // The second failure is counted, under the report the first made.
      expect(h.alarm.errors).toEqual({ count: 2, reportedAt: h.clock.now() - MIN })
      h.clock.advance(HOUR)
      yield* h.core.alarm
      expect(h.reports).toHaveLength(2)
      h.store.beforeGet = undefined
      yield* h.core.alarm
      h.store.beforeGet = () => {
        throw new Error('again')
      }
      yield* h.core.alarm
      expect(h.alarm.at).toBe(h.clock.now() + MIN)
    }),
  )

  it.effect('rethrows only when it cannot re-arm', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed()
      h.store.beforeGet = () => {
        throw new Error('storage down')
      }
      h.alarm.set = async () => {
        throw new Error('cannot set')
      }
      expect(yield* thrown(h.core.alarm)).toMatchObject({ message: 'cannot set' })
    }),
  )

  it.effect('keeps the error backoff and the report throttle across instances, and clears them after a success', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed()
      // A registry that keeps failing; every alarm runs on a fresh instance, as after an eviction.
      h.registry.put = async () => {
        throw new Error('kv down')
      }
      const delays: Array<number> = []
      for (const gap of [0, MIN, 5 * MIN, 30 * MIN, 2 * HOUR, 6 * HOUR]) {
        h.clock.advance(gap)
        yield* (yield* h.newCore()).alarm
        delays.push((h.alarm.at ?? 0) - h.clock.now())
      }
      expect(delays).toEqual([MIN, 5 * MIN, 30 * MIN, 2 * HOUR, 6 * HOUR, 6 * HOUR])
      // Reported at the first failure, then at the first failure an hour or more after the last report.
      expect(h.reports.map((r) => r.context.count)).toEqual([1, 5, 6])
      expect(h.alarm.errors).toEqual({ count: 6, reportedAt: h.clock.now() })

      h.registry.put = async () => {}
      h.clock.advance(6 * HOUR)
      yield* (yield* h.newCore()).alarm
      expect(h.alarm.errors).toBeUndefined()
      expect(h.alarm.at).toBe(h.store.record!.pairObtainedAt + 30 * DAY)
    }),
  )

  it.effect('does not re-arm when a destroy landed during a failed run', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      yield* h.seed()
      h.registry.put = async () => {
        await run(h.core.destroy({ shop: SHOP }))
        throw new Error('kv down')
      }
      yield* h.core.alarm
      expect(h.store.record).toBeUndefined()
      expect(h.alarm.at).toBeNull()
      expect(h.alarm.errors).toBeUndefined()
      expect(h.reports.map((r) => r.context.op)).toEqual(['alarm'])
    }),
  )

  it.effect('re-arms when a KV write fails after the token work', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed()
      h.registry.failNext = { op: 'put', error: new Error('kv down') }
      yield* h.core.alarm
      expect(h.alarm.at).toBe(h.clock.now() + MIN)
      yield* h.core.alarm
      expect(h.marker()).toBeDefined()
    }),
  )

  it.effect('a chain record that replaces an expired app_token cache mid-wipe keeps its alarm and marker', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      // A leftover app_token record in non-primary mode, quarantined for over 90 days.
      yield* h.seed({
        source: 'app_token',
        refresh: undefined,
        refreshExpires: undefined,
        expires: h.clock.now() - 91 * DAY,
      })
      const realDelete = h.registry.delete.bind(h.registry)
      let raced = false
      h.registry.delete = async (key: string) => {
        await realDelete(key)
        if (raced) {
          return
        }
        raced = true
        await run(
          h.core.putSession({
            shop: SHOP,
            session: {
              shop: SHOP,
              accessToken: 'shpat_chain_new',
              refreshToken: 'shprt_chain_new',
              expires: h.clock.now() + HOUR,
              refreshTokenExpires: h.clock.now() + 90 * DAY,
            },
          }),
        )
      }
      yield* h.core.alarm
      expect(h.store.record?.source).toBe('exchange')
      expect(h.store.deleteAlls).toBe(0)
      expect(h.alarm.at).not.toBeNull()
      expect(h.marker()).toBeDefined()
    }),
  )

  it.effect('cache branch does not clear the alarm of a racing chain replacement during KV I/O', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      // Seed a leftover app_token record in non-primary mode.
      yield* h.seed({ source: 'app_token', refresh: undefined, refreshExpires: undefined })
      const put = h.registry.put.bind(h.registry)
      let raced = false
      h.registry.put = async (key, value) => {
        await put(key, value)
        if (!raced) {
          raced = true
          await run(
            h.core.putSession({
              shop: SHOP,
              session: {
                shop: SHOP,
                isOnline: false,
                accessToken: 'shpat_chain_new',
                refreshToken: 'shprt_chain_new',
                expires: h.clock.now() + HOUR,
                refreshTokenExpires: h.clock.now() + 90 * DAY,
                scope: 'read_products',
              },
            }),
          )
        }
      }
      yield* h.core.alarm
      expect(h.store.record?.source).toBe('exchange')
      expect(h.alarm.at).not.toBeNull()
    }),
  )
})
