import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'

import type { GetSessionResult } from '../../../src/types.js'
import { CRED_FP, CUTOFF, DAY, HOUR, MIN, SHOP, failure, fp, makeHarness, settle, success } from './fakes.js'

function token(result: GetSessionResult): string | undefined {
  return result.status === 'ok' ? result.session.accessToken : undefined
}

describe('getSession: no record', () => {
  it.effect('answers none without legacy KV and sets no alarm', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      expect(yield* h.get()).toEqual({ status: 'none' })
      expect(h.alarm.at).toBeNull()
      expect(h.tokens.calls).toEqual([])
    }),
  )

  it.effect('tries a legacy import first, then answers none when KV has nothing', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      expect(yield* h.get()).toEqual({ status: 'none' })
      expect(h.legacyKv?.ops).toContainEqual({ op: 'get', key: `offline_${SHOP}` })
      // Nothing was written: no record, no marker, no KV writes.
      expect(h.legacyKv?.ops.filter((op) => op.op === 'put' || op.op === 'delete')).toEqual([])
      expect(h.store.record).toBeUndefined()
      expect(h.marker()).toBeUndefined()
    }),
  )

  it.effect('serves an imported legacy token on first use, without migrating inline', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true, migrateLegacy: true })
      h.legacyKv?.setJson(`offline_${SHOP}`, [
        ['id', `offline_${SHOP}`],
        ['shop', SHOP],
        ['state', ''],
        ['isOnline', false],
        ['scope', 'read_products'],
        ['accessToken', 'legacy-kv'],
      ])
      expect(yield* h.get()).toEqual({
        status: 'ok',
        session: { shop: SHOP, scope: 'read_products', accessToken: 'legacy-kv' },
        tokenFp: yield* fp('legacy-kv'),
      })
      expect(h.tokens.calls).toEqual([])
      expect(h.alarm.at).toBe(h.clock.now() + 5 * MIN)
    }),
  )

  it.effect('answers tokenless (import_failed) when the legacy KV read fails, reporting once', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      for (let i = 0; i < 2; i++) {
        h.legacyKv!.failNext = { op: 'get', error: new Error('KV GET failed: 503') }
        expect(yield* h.get()).toEqual({ status: 'tokenless', reason: 'import_failed' })
      }
      expect(h.reports.map((r) => r.context)).toEqual([{ shop: SHOP, op: 'import', kind: 'error', code: 'Error' }])
      expect(h.store.record).toBeUndefined()
      // Once KV answers again, the shop is imported as usual.
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-kv']])
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: 'legacy-kv' } })
    }),
  )

  it.effect('serves a record that appeared while the failed import ran', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      h.legacyKv!.get = async () => {
        await run(
          h.core.putSession({
            shop: SHOP,
            session: { shop: SHOP, accessToken: 'x-access', refreshToken: 'x-refresh', expires: h.clock.now() + HOUR },
          }),
        )
        throw new Error('KV GET failed: 503')
      }
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: 'x-access' } })
    }),
  )
})

describe('getSession: unreadable record', () => {
  it.effect('answers tokenless, keeps the record, reports once, and re-checks in 6 h', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const seeded = yield* h.seed({ scope: 'read_orders' })
      h.keyring.unknownKids.add('kid-a')
      expect(yield* h.get()).toEqual({
        status: 'tokenless',
        reason: 'unreadable',
        scope: 'read_orders',
        expires: seeded.expires,
      })
      yield* h.get()
      expect(h.reports.filter((r) => r.context.op === 'unreadable')).toHaveLength(1)
      expect(h.store.record).toEqual(seeded)
      expect(h.alarm.at).toBe(h.clock.now() + 6 * HOUR)
      expect(h.tokens.calls).toEqual([])
    }),
  )

  it.effect('counts an unreadable refresh token as unreadable even when the access token opens', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const record = yield* h.seed()
      h.store.record = { ...record, refresh: { ...record.refresh!, kid: 'kid-old' } }
      h.keyring.unknownKids.add('kid-old')
      expect(yield* h.get()).toMatchObject({ status: 'tokenless', reason: 'unreadable' })
    }),
  )
})

describe('getSession: quarantine', () => {
  it.effect('answers needs_reauth without calling Shopify when the credentials are unchanged', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ needsReauth: { since: h.clock.now() - DAY, reason: 'refresh_rejected', credFp: CRED_FP } })
      expect(yield* h.get()).toEqual({
        status: 'needs_reauth',
        since: h.clock.now() - DAY,
        reason: 'refresh_rejected',
      })
      expect(h.tokens.calls).toEqual([])
    }),
  )

  it.effect('retries the quarantined chain once after the credentials changed, and serves on success', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({
        expires: h.clock.now() - HOUR,
        needsReauth: { since: h.clock.now() - DAY, reason: 'refresh_rejected', credFp: 'old-cred' },
      })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))
      expect(token(yield* h.get())).toBe('access-2')
      expect(h.tokens.calls).toEqual([{ kind: 'refresh', shop: SHOP, token: 'refresh-1' }])
      expect(h.store.record?.needsReauth).toBeUndefined()
    }),
  )

  it.effect('stays quarantined, now under the new credentials, when the retry is rejected too', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const since = h.clock.now() - DAY
      yield* h.seed({ needsReauth: { since, reason: 'refresh_rejected', credFp: 'old-cred' } })
      h.tokens.onRefresh(failure(h.clock, 'terminal'))
      expect(yield* h.get()).toEqual({ status: 'needs_reauth', since, reason: 'refresh_rejected' })
      expect(h.store.record?.needsReauth).toEqual({ since, reason: 'refresh_rejected', credFp: CRED_FP })
      expect(yield* h.get()).toMatchObject({ status: 'needs_reauth' })
      expect(h.tokens.calls).toHaveLength(1)
    }),
  )

  it.effect('retries a rejected legacy token with a migration', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seedLegacy({ needsReauth: { since: h.clock.now(), reason: 'legacy_rejected', credFp: 'old-cred' } })
      h.tokens.onMigrate(success(h.clock, { access: 'access-m', refresh: 'refresh-m' }))
      expect(token(yield* h.get())).toBe('access-m')
      expect(h.tokens.calls).toEqual([{ kind: 'migrate', shop: SHOP, token: 'legacy-1' }])
      expect(h.store.record?.source).toBe('migrate')
    }),
  )
})

describe('getSession: legacy token', () => {
  it.effect('serves it without expires and never migrates inline', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true })
      yield* h.seedLegacy({ scope: 's' })
      expect(yield* h.get()).toEqual({
        status: 'ok',
        session: { shop: SHOP, scope: 's', accessToken: 'legacy-1' },
        tokenFp: yield* fp('legacy-1'),
      })
      expect(h.tokens.calls).toEqual([])
    }),
  )

  it.effect('stops serving it at the cutoff, after a 401 and after an ambiguous migration', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seedLegacy()
      h.clock.t = CUTOFF
      expect(yield* h.get()).toEqual({ status: 'tokenless', reason: 'legacy_unusable' })

      const invalid = yield* makeHarness()
      yield* invalid.seedLegacy({ tokenInvalid: true })
      expect(yield* invalid.get()).toMatchObject({ status: 'tokenless', reason: 'legacy_unusable' })

      const ambiguous = yield* makeHarness()
      yield* ambiguous.seedLegacy({
        failures: {
          count: 1,
          kind: 'transient',
          code: 'timeout',
          since: 0,
          retryAt: ambiguous.clock.now() + MIN,
          ambiguousSince: ambiguous.clock.now() - MIN,
          credFp: CRED_FP,
        },
      })
      expect(yield* ambiguous.get()).toMatchObject({ status: 'tokenless', reason: 'legacy_unusable' })
    }),
  )
})

describe('getSession: legacy token with a migration outstanding', () => {
  it.effect('joins a migration in flight and serves its result', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true, callerWaitMs: 2000 })
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - HOUR })
      const d = h.tokens.deferMigrate()
      const alarm = yield* Effect.forkChild(h.core.alarm)
      yield* h.tokens.waitForCalls(1)
      const waiting = yield* Effect.forkChild(h.get())
      yield* settle()
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-m', refresh: 'refresh-m' }))
      expect(token(yield* Fiber.join(waiting))).toBe('access-m')
      yield* Fiber.join(alarm)
      expect(h.tokens.calls).toHaveLength(1)
    }),
  )

  it.effect('answers tokenless, not the legacy token, when the migration outlasts the wait', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true, callerWaitMs: 20 })
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - HOUR })
      const d = h.tokens.deferMigrate()
      const alarm = yield* Effect.forkChild(h.core.alarm)
      yield* h.tokens.waitForCalls(1)
      expect(yield* h.get()).toEqual({ status: 'tokenless', reason: 'legacy_unusable' })
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-m', refresh: 'refresh-m' }))
      yield* Fiber.join(alarm)
      expect(token(yield* h.get())).toBe('access-m')
    }),
  )

  it.effect('stops serving it after a migration whose outcome was lost, until the replay lands', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true })
      yield* h.seedLegacy({ attemptSince: h.clock.now() - 2 * MIN })
      expect(yield* h.get()).toEqual({ status: 'tokenless', reason: 'legacy_unusable' })
      expect(h.tokens.calls).toEqual([])
    }),
  )
})

describe('getSession: expiring token without a refresh token', () => {
  it.effect('serves while above the requested validity, then answers needs_reauth', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ refresh: null, expires: h.clock.now() + 20 * MIN })
      expect(token(yield* h.get())).toBe('access-1')
      expect(yield* h.get(30 * MIN)).toEqual({
        status: 'needs_reauth',
        since: h.clock.now(),
        reason: 'no_refresh_token',
      })
      h.clock.advance(HOUR)
      expect(yield* h.get()).toEqual({
        status: 'needs_reauth',
        since: h.clock.now() - 40 * MIN,
        reason: 'no_refresh_token',
      })
      expect(h.tokens.calls).toEqual([])
    }),
  )
})

describe('getSession: expiring token with a refresh token', () => {
  it.effect('serves a healthy token and self-heals the keepalive alarm', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ scope: 's' })
      expect(yield* h.get()).toEqual({
        status: 'ok',
        session: { shop: SHOP, scope: 's', accessToken: 'access-1', expires: h.clock.now() + HOUR },
        tokenFp: yield* fp('access-1'),
      })
      expect(h.alarm.at).toBe(h.clock.now() + 30 * DAY)
      h.alarm.at = h.clock.now() + 5 * DAY
      yield* h.get()
      expect(h.alarm.at).toBe(h.clock.now() + 5 * DAY)
    }),
  )

  it.effect('refreshes inline below the floor and serves the new token', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + 5 * MIN })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))
      const result = yield* h.get()
      expect(result).toMatchObject({
        status: 'ok',
        session: { accessToken: 'access-2', expires: h.clock.now() + HOUR },
      })
      expect(result.status === 'ok' && result.tokenFp).toBe(yield* fp('access-2'))
      expect(h.stored().refresh).toBe('refresh-2')
    }),
  )

  it.effect('honours a larger minValidityMs', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + 15 * MIN })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(token(yield* h.get(20 * MIN, 'app'))).toBe('access-2')
    }),
  )

  it.effect('caps minValidityMs at 40 min', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      // 45 min left covers the cap, so an hour's request is served as is.
      yield* h.seed({ expires: h.clock.now() + 45 * MIN })
      expect(token(yield* h.get(HOUR))).toBe('access-1')
      expect(h.tokens.calls).toEqual([])
      // 35 min left does not: it refreshes first.
      yield* h.seed({ expires: h.clock.now() + 35 * MIN })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(token(yield* h.get(HOUR))).toBe('access-2')
    }),
  )

  it.effect('falls back to the current token when the refresh fails and it has more than 30 s left', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + 2 * MIN })
      h.tokens.onRefresh(failure(h.clock, 'transient'))
      expect(token(yield* h.get())).toBe('access-1')
      expect(h.store.record?.failures).toMatchObject({ count: 1, kind: 'transient', code: 'http_503' })
    }),
  )

  it.effect('answers tokenless with retryAfterMs when the refresh fails and the token is nearly gone', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + 20_000, scope: 's' })
      h.tokens.onRefresh(failure(h.clock, 'transient'))
      expect(yield* h.get()).toEqual({
        status: 'tokenless',
        reason: 'token_endpoint',
        scope: 's',
        expires: h.clock.now() + 20_000,
        retryAfterMs: 10_000,
      })
    }),
  )

  it.effect('never serves a token reported invalid', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ tokenInvalid: true })
      h.tokens.onRefresh(failure(h.clock, 'transient'))
      expect(yield* h.get()).toMatchObject({ status: 'tokenless', reason: 'token_endpoint' })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      h.clock.advance(MIN)
      expect(token(yield* h.get())).toBe('access-2')
      expect(h.store.record?.tokenInvalid).toBeUndefined()
    }),
  )

  it.effect('refreshes an imported record that has no access token', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ token: null, tokenInvalid: true, source: 'import', expires: h.clock.now() - HOUR })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(token(yield* h.get())).toBe('access-2')
    }),
  )

  it.effect('answers needs_reauth when the refresh is rejected', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + MIN })
      h.tokens.onRefresh(failure(h.clock, 'terminal'))
      expect(yield* h.get()).toEqual({ status: 'needs_reauth', since: h.clock.now(), reason: 'refresh_rejected' })
    }),
  )
})

describe('getSession: background soft refresh', () => {
  it.effect('answers with the current token and refreshes under waitUntil', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + 10 * MIN })
      const d = h.tokens.deferRefresh()
      expect(token(yield* h.get())).toBe('access-1')
      yield* h.tokens.waitForCalls(1)
      // A second caller in the window neither waits nor starts another call.
      expect(token(yield* h.get())).toBe('access-1')
      expect(h.tokens.calls).toHaveLength(1)
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))
      yield* h.drain
      expect(h.stored()).toMatchObject({ token: 'access-2', refresh: 'refresh-2' })
      expect(token(yield* h.get())).toBe('access-2')
    }),
  )

  it.effect('does not start one in cooldown', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({
        expires: h.clock.now() + 10 * MIN,
        failures: { count: 1, kind: 'transient', code: 'x', since: 0, retryAt: h.clock.now() + MIN, credFp: CRED_FP },
      })
      expect(token(yield* h.get())).toBe('access-1')
      expect(h.tokens.calls).toEqual([])
    }),
  )
})

const failures = (retryAt: number, credFp = CRED_FP) => ({
  count: 2,
  kind: 'transient' as const,
  code: 'http_503',
  since: 0,
  retryAt,
  credFp,
})

describe('getSession: cooldown', () => {
  it.effect('blocks request-initiated calls and answers with retryAfterMs', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + 10_000, failures: failures(h.clock.now() + 90_000) })
      expect(yield* h.get()).toMatchObject({ status: 'tokenless', reason: 'token_endpoint', retryAfterMs: 90_000 })
      yield* h.seed({ expires: h.clock.now() + 3 * MIN, failures: failures(h.clock.now() + 90_000) })
      expect(token(yield* h.get())).toBe('access-1')
      expect(h.tokens.calls).toEqual([])
    }),
  )

  it.effect('is ignored when the credentials changed', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + 10_000, failures: failures(h.clock.now() + HOUR, 'old-cred') })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(token(yield* h.get())).toBe('access-2')
    }),
  )

  it.effect('still lets a caller join a call already in flight', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 2000 })
      yield* h.seed({ expires: h.clock.now() + 10 * MIN })
      const d = h.tokens.deferRefresh()
      // Starts the background refresh.
      yield* h.get()
      // The record now shows a cooldown (e.g. from another failure), but the in-flight call may be joined.
      h.store.record = {
        ...h.store.record!,
        failures: failures(h.clock.now() + HOUR),
        expires: h.clock.now() + MIN,
      }
      const waiting = yield* Effect.forkChild(h.get())
      yield* settle()
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-2' }))
      expect(token(yield* Fiber.join(waiting))).toBe('access-2')
      expect(h.tokens.calls).toHaveLength(1)
    }),
  )
})

describe('getSession: caller wait', () => {
  it.effect('answers with the current token when the call outlasts the wait, and lands it later', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 20 })
      yield* h.seed({ expires: h.clock.now() + 2 * MIN })
      const d = h.tokens.deferRefresh()
      expect(token(yield* h.get())).toBe('access-1')
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-2' }))
      yield* h.drain
      expect(h.stored().token).toBe('access-2')
    }),
  )

  it.effect('answers tokenless with a short retry when nothing usable is left', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 20 })
      yield* h.seed({ expires: h.clock.now() - MIN })
      const d = h.tokens.deferRefresh()
      expect(yield* h.get()).toMatchObject({ status: 'tokenless', reason: 'token_endpoint', retryAfterMs: 1000 })
      yield* Deferred.succeed(d, failure(h.clock, 'transient'))
      yield* h.drain
    }),
  )
})

describe('getSession: single flight', () => {
  it.effect('makes one refresh for many concurrent callers', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 2000 })
      yield* h.seed({ expires: h.clock.now() + MIN })
      const d = h.tokens.deferRefresh()
      const callers = yield* Effect.forkChild(
        Effect.all(
          Array.from({ length: 10 }, () => h.get()),
          { concurrency: 'unbounded' },
        ),
      )
      yield* h.tokens.waitForCalls(1)
      yield* settle()
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))
      const results = yield* Fiber.join(callers)
      expect(results.map(token)).toEqual(Array(10).fill('access-2'))
      expect(h.tokens.calls).toHaveLength(1)
    }),
  )

  it.effect('keeps tokens out of reports and logs', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + MIN })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', refresh: null, expiresIn: null }))
      yield* h.get()
      h.clock.advance(2 * MIN)
      h.tokens.onRefresh(failure(h.clock, 'terminal'))
      h.store.record = { ...h.store.record!, expires: h.clock.now() }
      yield* h.get()
      expect(h.reports.length).toBeGreaterThan(0)
      const everything = JSON.stringify(h.reports.map((r) => [r.message, r.context])) + h.logs.join('\n')
      for (const secret of ['access-1', 'access-2', 'refresh-1', 'refresh-2']) {
        expect(everything).not.toContain(secret)
      }
    }),
  )
})
