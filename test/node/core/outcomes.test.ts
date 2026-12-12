import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'

import { CRED_FP, DAY, HOUR, MIN, SHOP, failure, fp, makeHarness, settle, success } from './fakes.js'
import type { Harness } from './fakes.js'

/** A record whose access token is under the floor, so getSession refreshes inline. */
function due(h: Harness, extra: Parameters<Harness['seed']>[0] = {}) {
  return h.seed({ expires: h.clock.now() + MIN, ...extra })
}

describe('success', () => {
  it.effect('replaces the pair and clears alternates, tokenInvalid and failures', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h, {
        scope: 'old',
        alternates: ['a1'],
        tokenInvalid: true,
        source: 'exchange',
        chainOriginExpires: 777,
        failures: { count: 1, kind: 'transient', code: 'x', since: 0, retryAt: 0, credFp: CRED_FP },
      })
      h.tokens.onRefresh(
        success(h.clock, { access: 'access-2', refresh: 'refresh-2', scope: 'new', refreshExpiresIn: 86_400 }),
      )
      yield* h.get()
      const record = h.store.record!
      expect(record).toEqual({
        v: 1,
        shop: SHOP,
        scope: 'new',
        token: record.token,
        tokenFp: yield* fp('access-2'),
        expires: h.clock.now() + HOUR,
        refresh: record.refresh,
        refreshFp: yield* fp('refresh-2'),
        refreshExpires: h.clock.now() + DAY,
        source: 'refresh',
        pairObtainedAt: h.clock.now(),
        chainOriginExpires: 777,
      })
      expect(h.keyring.peek(record.refresh)).toEqual({ aad: `${SHOP}|refresh`, plaintext: 'refresh-2' })
      // A one-day refresh lifetime is already inside the keepalive margin.
      expect(h.alarm.at).toBe(h.clock.now() + MIN)
    }),
  )

  it.effect('defaults a missing expires_in to 30 min and reports the field name', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h)
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', expiresIn: null }))
      yield* h.get()
      expect(h.store.record?.expires).toBe(h.clock.now() + 30 * MIN)
      const report = h.reports.find((r) => r.context.code === 'missing_fields')
      expect(report?.message).toContain('expires_in')
      expect(report?.context).toEqual({
        shop: SHOP,
        op: 'refresh',
        kind: 'success',
        code: 'missing_fields',
        requestId: 'req-ok',
      })
    }),
  )

  it.effect('defaults a missing refresh_token_expires_in to 60 days', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h)
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', refreshExpiresIn: null }))
      yield* h.get()
      expect(h.store.record?.refreshExpires).toBe(h.clock.now() + 60 * DAY)
      expect(h.reports.find((r) => r.context.code === 'missing_fields')?.message).toContain('refresh_token_expires_in')
    }),
  )

  it.effect('keeps the scope when the response has none, without reporting', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h, { scope: 'read_products' })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', scope: null }))
      yield* h.get()
      expect(h.store.record?.scope).toBe('read_products')
      expect(h.reports).toEqual([])
    }),
  )

  it.effect('keeps the presented refresh token when the response has none and retries it soon', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      // A lifetime no default produces, so keeping the known one is what the check sees.
      const seeded = yield* due(h, { refreshExpires: h.clock.now() + 50 * DAY })
      const sentAt = h.clock.now()
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', refresh: null, refreshExpiresIn: null }))
      yield* h.get()
      const record = h.store.record!
      expect(h.stored()).toMatchObject({ token: 'access-2', refresh: 'refresh-1' })
      expect(record.refresh).toEqual(seeded.refresh)
      expect(record.refreshExpires).toBe(seeded.refreshExpires)
      expect(record.failures).toMatchObject({
        kind: 'transient',
        code: 'missing_refresh_token',
        retryAt: h.clock.now() + MIN,
        ambiguousSince: sentAt,
      })
      expect(h.alarm.at).toBe(h.clock.now() + MIN)
      // The alarm presents the same refresh token again; the retry returns the same pair, so its expiry
      // dates from the first send.
      h.clock.advance(MIN)
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))
      yield* h.core.alarm
      expect(h.tokens.calls.map((c) => c.token)).toEqual(['refresh-1', 'refresh-1'])
      expect(h.store.record?.failures).toBeUndefined()
      expect(h.store.record?.expires).toBe(sentAt + HOUR)
      expect(h.stored().refresh).toBe('refresh-2')
    }),
  )
})

describe('transient and ambiguous failures', () => {
  it.effect('records the failure, keeps everything, and dates the next success from the first ambiguous send', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const seeded = yield* due(h)
      const firstSend = h.clock.now()
      h.tokens.onRefresh(failure(h.clock, 'transient', { code: 'timeout', ambiguous: true, status: undefined }))
      yield* h.get()
      expect(h.store.record).toEqual({
        ...seeded,
        // Shopify may have processed it, so the marker written before the call stays.
        attemptSince: firstSend,
        failures: {
          count: 1,
          kind: 'transient',
          code: 'timeout',
          since: firstSend,
          retryAt: firstSend + 10_000,
          ambiguousSince: firstSend,
          credFp: CRED_FP,
          reported: 'transient:timeout',
        },
      })
      expect(h.alarm.at).toBe(firstSend + MIN)

      h.clock.advance(20_000)
      h.tokens.onRefresh(failure(h.clock, 'transient', { code: 'http_502', ambiguous: true }))
      yield* h.get()
      expect(h.store.record?.failures).toMatchObject({ count: 2, ambiguousSince: firstSend, code: 'http_502' })

      h.clock.advance(MIN)
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', expiresIn: 3600 }))
      yield* h.get()
      expect(h.store.record?.expires).toBe(firstSend + HOUR)
      expect(h.store.record?.failures).toBeUndefined()
    }),
  )

  it.effect('reports each kind:code transition once', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h)
      for (const code of ['http_503', 'http_503', 'http_429', 'http_429']) {
        h.tokens.onRefresh(failure(h.clock, 'transient', { code }))
        yield* h.get()
        h.clock.advance(5 * MIN)
        h.store.record = { ...h.store.record!, expires: h.clock.now() + MIN }
      }
      expect(h.reports.map((r) => r.context.code)).toEqual(['http_503', 'http_429'])
      expect(h.reports[1]?.context).toMatchObject({ op: 'refresh', kind: 'transient', status: 503, count: 3 })
      // Every failure is logged by its machine code, and the logs carry no secrets.
      const logged = h.logs.join('\n')
      for (const code of ['http_503', 'http_429']) {
        expect(logged).toContain(`"code":"${code}"`)
      }
      for (const secret of ['access-1', 'refresh-1', CRED_FP]) {
        expect(logged).not.toContain(secret)
      }
    }),
  )

  it.effect('honours Retry-After on request-driven calls', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h)
      h.tokens.onRefresh(failure(h.clock, 'transient', { code: 'http_429', status: 429, retryAfterMs: 45_000 }))
      yield* h.get()
      expect(h.store.record?.failures?.retryAt).toBe(h.clock.now() + 45_000)
    }),
  )

  it.effect('backs off 6 h on shop and configuration problems, keeping everything', () =>
    Effect.gen(function* () {
      for (const kind of ['shop_unavailable', 'configuration'] as const) {
        const h = yield* makeHarness()
        const seeded = yield* due(h)
        h.tokens.onRefresh(failure(h.clock, kind))
        yield* h.get()
        expect(h.store.record).toEqual({
          ...seeded,
          failures: expect.objectContaining({ kind, retryAt: h.clock.now() + 6 * HOUR }),
        })
        expect(h.alarm.at).toBe(h.clock.now() + 6 * HOUR)
      }
    }),
  )

  it.effect('treats a throwing token client as an ambiguous transient failure', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h)
      h.tokens.onRefresh(new Error('boom shpat_secret'))
      yield* h.get()
      expect(h.store.record?.failures).toMatchObject({
        kind: 'transient',
        code: 'exception',
        ambiguousSince: h.clock.now(),
      })
      expect(JSON.stringify(h.reports.map((r) => r.context)) + h.logs.join('')).not.toContain('shpat_secret')
    }),
  )
})

describe('terminal results', () => {
  it.effect('quarantines, keeps sealed fields, reports, and never serves the token', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const seeded = yield* due(h, { expires: h.clock.now() + MIN })
      h.tokens.onRefresh(failure(h.clock, 'terminal'))
      expect(yield* h.get()).toEqual({ status: 'needs_reauth', since: h.clock.now(), reason: 'refresh_rejected' })
      expect(h.store.record).toEqual({
        ...seeded,
        needsReauth: { since: h.clock.now(), reason: 'refresh_rejected', credFp: CRED_FP },
      })
      expect(h.reports.map((r) => r.context)).toEqual([
        { shop: SHOP, op: 'refresh', kind: 'terminal', code: 'invalid_request', status: 401, requestId: 'req-fail' },
      ])
      // Even with a valid-looking token, a quarantined record is not served or refreshed.
      h.store.record = { ...h.store.record!, expires: h.clock.now() + HOUR }
      expect(yield* h.get()).toMatchObject({ status: 'needs_reauth' })
      expect(h.alarm.at).toBe(h.clock.now() + 90 * DAY)
      expect(h.tokens.calls).toHaveLength(1)
    }),
  )

  it.effect('presents alternates newest first and promotes the one that succeeds', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h, { alternates: ['alt-new', 'alt-mid', 'alt-old'] })
      h.tokens.onRefresh(
        failure(h.clock, 'terminal'),
        failure(h.clock, 'terminal'),
        success(h.clock, { access: 'access-3', refresh: 'refresh-3' }),
      )
      const result = yield* h.get()
      expect(result).toMatchObject({ status: 'ok', session: { accessToken: 'access-3' } })
      expect(h.tokens.calls.map((c) => c.token)).toEqual(['refresh-1', 'alt-new', 'alt-mid'])
      expect(h.stored()).toMatchObject({ token: 'access-3', refresh: 'refresh-3', alternates: [] })
      expect(h.store.record?.alternates).toBeUndefined()
    }),
  )

  it.effect('keeps the winning alternate as the refresh token when its response has none', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h, { alternates: ['alt-new'] })
      h.tokens.onRefresh(failure(h.clock, 'terminal'), success(h.clock, { access: 'access-3', refresh: null }))
      yield* h.get()
      expect(h.stored()).toMatchObject({ token: 'access-3', refresh: 'alt-new' })
      expect(h.keyring.peek(h.store.record?.refresh)?.aad).toBe(`${SHOP}|refresh`)
      expect(h.store.record?.refreshFp).toBe(yield* fp('alt-new'))
      expect(h.store.record?.failures?.code).toBe('missing_refresh_token')
    }),
  )

  it.effect('is transient, not terminal, when any alternate attempt is transient', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const seeded = yield* due(h, { alternates: ['alt-1', 'alt-2'] })
      h.tokens.onRefresh(
        failure(h.clock, 'terminal'),
        failure(h.clock, 'transient', { code: 'timeout', ambiguous: true }),
        failure(h.clock, 'terminal'),
      )
      yield* h.get()
      expect(h.store.record?.needsReauth).toBeUndefined()
      expect(h.store.record).toEqual({
        ...seeded,
        attemptSince: h.clock.now(),
        failures: expect.objectContaining({ kind: 'transient', code: 'timeout' }),
      })
      expect(h.store.record?.failures?.ambiguousSince).toBe(h.clock.now())
    }),
  )

  it.effect('quarantines only when every presented token is rejected, keeping the alternates', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const seeded = yield* due(h, { alternates: ['alt-1', 'alt-2'] })
      h.tokens.onRefresh(failure(h.clock, 'terminal'), failure(h.clock, 'terminal'), failure(h.clock, 'terminal'))
      yield* h.get()
      expect(h.store.record?.needsReauth?.reason).toBe('refresh_rejected')
      expect(h.store.record?.alternates).toEqual(seeded.alternates)
    }),
  )

  it.effect('skips alternates it cannot decrypt', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h, { alternates: ['alt-1', 'alt-2'] })
      const [first, ...rest] = h.store.record!.alternates!
      h.store.record = {
        ...h.store.record!,
        alternates: [{ ...first!, refresh: { ...first!.refresh, kid: 'kid-gone' } }, ...rest],
      }
      h.keyring.unknownKids.add('kid-gone')
      h.tokens.onRefresh(failure(h.clock, 'terminal'), success(h.clock, { access: 'access-2' }))
      yield* h.get()
      expect(h.tokens.calls.map((c) => c.token)).toEqual(['refresh-1', 'alt-2'])
    }),
  )

  it.effect('does not present alternates when the primary failed for another reason', () =>
    Effect.gen(function* () {
      for (const kind of ['transient', 'shop_unavailable', 'configuration'] as const) {
        const h = yield* makeHarness()
        yield* due(h, { alternates: ['alt-1'] })
        h.tokens.onRefresh(failure(h.clock, kind))
        yield* h.get()
        expect(h.tokens.calls.map((c) => c.token)).toEqual(['refresh-1'])
        expect(h.store.record?.failures?.kind).toBe(kind)
      }
    }),
  )

  it.effect('records a transient alternate outcome over a shop_unavailable one', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h, { alternates: ['alt-1', 'alt-2'] })
      h.tokens.onRefresh(
        failure(h.clock, 'terminal'),
        failure(h.clock, 'shop_unavailable'),
        failure(h.clock, 'transient', { code: 'http_429', status: 429 }),
      )
      yield* h.get()
      expect(h.store.record?.failures).toMatchObject({ kind: 'transient', code: 'http_429' })
      expect(h.store.record?.failures?.retryAt).toBe(h.clock.now() + 10_000)
    }),
  )

  it.effect('does not quarantine over an alternate filed while the call was out', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 2000 })
      yield* due(h, { source: 'refresh', chainOriginExpires: h.clock.now() + 2 * HOUR })
      const d = h.tokens.deferRefresh()
      const pending = yield* Effect.forkChild(h.get())
      yield* h.tokens.waitForCalls(1)
      yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, accessToken: 'late', refreshToken: 'late-refresh', expires: h.clock.now() + HOUR },
      })
      expect(h.stored().alternates).toEqual(['late-refresh'])
      yield* Deferred.succeed(d, failure(h.clock, 'terminal'))
      yield* Fiber.join(pending)
      expect(h.store.record?.needsReauth).toBeUndefined()
      expect(h.store.record?.failures?.code).toBe('untried_alternates')
      // The next attempt presents it.
      h.clock.advance(MIN)
      h.tokens.onRefresh(failure(h.clock, 'terminal'), success(h.clock, { access: 'access-9' }))
      yield* h.core.alarm
      expect(h.tokens.calls.map((c) => c.token)).toEqual(['refresh-1', 'refresh-1', 'late-refresh'])
      expect(h.stored().token).toBe('access-9')
    }),
  )
})

describe('migration outcomes', () => {
  it.effect('upgrades a legacy token and deletes the legacy KV keys', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true, migrateLegacy: true })
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - HOUR, scope: 's' })
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-1']])
      h.legacyKv!.setJson(`shop:${SHOP}`, [`offline_${SHOP}`])
      h.tokens.onMigrate(success(h.clock, { access: 'access-m', refresh: 'refresh-m', scope: null }))
      yield* h.core.alarm
      expect(h.tokens.calls).toEqual([{ kind: 'migrate', shop: SHOP, token: 'legacy-1' }])
      expect(h.store.record).toMatchObject({
        source: 'migrate',
        scope: 's',
        expires: h.clock.now() + HOUR,
        chainOriginExpires: h.clock.now() + HOUR,
      })
      expect(h.stored()).toMatchObject({ token: 'access-m', refresh: 'refresh-m' })
      expect(h.legacyKv!.data.size).toBe(0)
    }),
  )

  it.effect('deletes the legacy KV keys as soon as a migration outside the alarm succeeds', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      yield* h.seedLegacy({ needsReauth: { since: h.clock.now(), reason: 'legacy_rejected', credFp: 'old-cred' } })
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-1']])
      h.legacyKv!.setJson(`shop:${SHOP}`, [`offline_${SHOP}`])
      h.tokens.onMigrate(success(h.clock, { access: 'access-m', refresh: 'refresh-m' }))
      // The credential-fix retry runs from getSession, so no alarm tail cleans up after it.
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: 'access-m' } })
      expect(h.legacyKv!.data.size).toBe(0)
    }),
  )

  it.effect('dates a replayed migration from now: Shopify extends its access token', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true })
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - 10 * MIN })
      h.tokens.onMigrate(failure(h.clock, 'transient', { code: 'timeout', ambiguous: true, status: undefined }))
      yield* h.core.alarm
      // Hours of 5xx later, the replay returns the pair.
      h.clock.advance(2 * HOUR)
      h.tokens.onMigrate(success(h.clock, { access: 'access-m', refresh: 'refresh-m', expiresIn: 3600 }))
      yield* h.core.alarm
      expect(h.store.record).toMatchObject({ expires: h.clock.now() + HOUR, chainOriginExpires: h.clock.now() + HOUR })
      // Served without another refresh.
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: 'access-m' } })
    }),
  )

  it.effect('treats a migration without a refresh token as ambiguous and stops serving the legacy token', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true })
      const seeded = yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - HOUR })
      h.tokens.onMigrate(success(h.clock, { access: 'access-m', refresh: null }))
      yield* h.core.alarm
      expect(h.store.record).toEqual({
        ...seeded,
        attemptSince: h.clock.now(),
        failures: expect.objectContaining({
          kind: 'transient',
          code: 'missing_refresh_token',
          ambiguousSince: h.clock.now(),
        }),
      })
      expect(yield* h.get()).toMatchObject({ status: 'tokenless', reason: 'legacy_unusable' })
    }),
  )

  it.effect('quarantines a rejected legacy token, deletes its KV copy and only logs it', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true, legacy: true })
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - HOUR })
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-1']])
      h.legacyKv!.setJson(`shop:${SHOP}`, [`offline_${SHOP}`])
      h.tokens.onMigrate(failure(h.clock, 'terminal', { code: 'invalid_subject_token', status: 400 }))
      yield* h.core.alarm
      expect(h.legacyKv!.data.size).toBe(0)
      expect(h.store.record?.needsReauth).toEqual({ since: h.clock.now(), reason: 'legacy_rejected', credFp: CRED_FP })
      expect(h.reports).toEqual([])
      expect(h.logs.some((line) => line.includes('invalid_subject_token'))).toBe(true)
      expect(yield* h.get()).toMatchObject({ status: 'needs_reauth', reason: 'legacy_rejected' })
    }),
  )
})

describe('the pre-call marker (attemptSince)', () => {
  const RESET = new Error('Durable Object reset because its code was updated')

  it.effect('is written before the call is sent, without moving version', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 2000 })
      const seeded = yield* due(h)
      const d = h.tokens.deferRefresh()
      const pending = yield* Effect.forkChild(h.get())
      yield* h.tokens.waitForCalls(1)
      expect(h.store.record).toEqual({ ...seeded, attemptSince: h.clock.now() })
      expect(yield* h.core.describe({ shop: SHOP })).toMatchObject({ attemptPending: true })
      // The call's own result still applies (the marker didn't move version) and clears it.
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-2' }))
      expect(yield* Fiber.join(pending)).toMatchObject({ status: 'ok', session: { accessToken: 'access-2' } })
      expect(h.store.record).not.toHaveProperty('attemptSince')
    }),
  )

  it.effect('keeps a replaced instance from sending at all: its marker write fails', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h)
      h.store.failPut = RESET
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: 'access-1' } })
      yield* h.drain
      expect(h.tokens.calls).toEqual([])
    }),
  )

  it.effect('goes with the outcome of a call Shopify certainly did not process', () =>
    Effect.gen(function* () {
      for (const [kind, fields] of [
        ['transient', { code: 'http_429', status: 429 }],
        ['configuration', {}],
        ['terminal', {}],
      ] as const) {
        const h = yield* makeHarness()
        yield* due(h)
        h.tokens.onRefresh(failure(h.clock, kind, fields))
        yield* h.get()
        expect(h.store.record).not.toHaveProperty('attemptSince')
      }
    }),
  )

  it.effect('stays after an ambiguous outcome, and a success clears it', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* due(h)
      const sentAt = h.clock.now()
      h.tokens.onRefresh(failure(h.clock, 'transient', { code: 'timeout', ambiguous: true, status: undefined }))
      yield* h.get()
      expect(h.store.record?.attemptSince).toBe(sentAt)
      h.clock.advance(MIN)
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      yield* h.get()
      expect(h.store.record).not.toHaveProperty('attemptSince')
      expect(h.store.record?.expires).toBe(sentAt + HOUR)
    }),
  )

  it.effect('keeps one left by an earlier lost call through later definite failures', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: false })
      const lostAt = h.clock.now() - 10 * MIN
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - DAY, attemptSince: lostAt })
      h.tokens.onMigrate(failure(h.clock, 'shop_unavailable', { code: 'http_423', status: 423 }))
      // Finishing it is recovery: the alarm migrates although the switch is off.
      yield* h.core.alarm
      expect(h.store.record?.attemptSince).toBe(lostAt)
      expect(yield* h.get()).toEqual({ status: 'tokenless', reason: 'legacy_unusable' })
      h.clock.advance(6 * HOUR)
      h.tokens.onMigrate(success(h.clock, { access: 'access-m', refresh: 'refresh-m' }))
      yield* h.core.alarm
      expect(h.store.record).not.toHaveProperty('attemptSince')
      expect(h.stored().token).toBe('access-m')
    }),
  )

  it.effect('recovers a migration whose result was lost with the instance, even with the switch off', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true })
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() - 10 * MIN })
      const d = h.tokens.deferMigrate()
      const alarm = yield* Effect.forkChild(h.core.alarm)
      yield* h.tokens.waitForCalls(1)
      // Shopify processes the migration (retiring the legacy token); the instance is replaced before it stores it.
      h.store.failPut = RESET
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-m', refresh: 'refresh-m' }))
      yield* Fiber.join(alarm)
      h.store.failPut = undefined
      expect(h.stored().token).toBe('legacy-1')

      const next = yield* h.newCore()
      expect(yield* next.getSession({ shop: SHOP, caller: 'library' })).toEqual({
        status: 'tokenless',
        reason: 'legacy_unusable',
      })
      h.flags.migrateLegacy = false
      h.clock.advance(MIN)
      h.tokens.onMigrate(success(h.clock, { access: 'access-m', refresh: 'refresh-m', expiresIn: 3600 }))
      yield* next.alarm
      expect(yield* next.getSession({ shop: SHOP, caller: 'library' })).toMatchObject({
        status: 'ok',
        session: { accessToken: 'access-m', expires: h.clock.now() + HOUR },
      })
    }),
  )

  it.effect('dates a refresh replayed after a lost result from the lost call, by the alarm or the next load', () =>
    Effect.gen(function* () {
      for (const replay of ['alarm', 'load'] as const) {
        const h = yield* makeHarness()
        const lostAt = h.clock.now()
        yield* h.seed({ expires: lostAt + 10 * MIN })
        const d = h.tokens.deferRefresh()
        // Served as is; the background refresh is processed by Shopify but its result is lost with the instance.
        expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: 'access-1' } })
        yield* h.tokens.waitForCalls(1)
        h.store.failPut = RESET
        yield* Deferred.succeed(d, success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))
        yield* h.drain
        h.store.failPut = undefined
        expect(h.store.record?.attemptSince).toBe(lostAt)
        // The marker write pulled the alarm in, so the call is replayed without waiting for traffic.
        expect(h.alarm.at).toBe(lostAt + MIN)

        // Presenting refresh-1 again gets the same pair back, dated from the lost call.
        const next = yield* h.newCore()
        h.clock.advance(replay === 'alarm' ? MIN : 9 * MIN)
        h.tokens.onRefresh(success(h.clock, { access: 'access-2', refresh: 'refresh-2', expiresIn: 3600 }))
        if (replay === 'alarm') {
          yield* next.alarm
        }
        expect(yield* next.getSession({ shop: SHOP, caller: 'library' })).toMatchObject({
          status: 'ok',
          session: { accessToken: 'access-2', expires: lostAt + HOUR },
        })
        expect(h.tokens.calls.map((c) => c.token)).toEqual(['refresh-1', 'refresh-1'])
      }
    }),
  )
})

describe('version discards', () => {
  it.effect('discards a refresh result when an exchange is accepted during the call', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 2000 })
      yield* due(h, { source: 'refresh', chainOriginExpires: h.clock.now() })
      const d = h.tokens.deferRefresh()
      const pending = yield* Effect.forkChild(h.get())
      yield* h.tokens.waitForCalls(1)
      const exchange = { shop: SHOP, accessToken: 'x-access', refreshToken: 'x-refresh', expires: h.clock.now() + HOUR }
      expect(yield* h.core.putSession({ shop: SHOP, session: exchange })).toEqual({ status: 'stored' })
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))
      const result = yield* Fiber.join(pending)
      expect(result).toMatchObject({ status: 'ok', session: { accessToken: 'x-access' } })
      expect(h.stored()).toMatchObject({ token: 'x-access', refresh: 'x-refresh' })
    }),
  )

  it.effect('discards a terminal result when an exchange is accepted during the call', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 2000 })
      yield* due(h, { source: 'refresh', chainOriginExpires: h.clock.now() })
      const d = h.tokens.deferRefresh()
      const pending = yield* Effect.forkChild(h.get())
      yield* h.tokens.waitForCalls(1)
      yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, accessToken: 'x-access', refreshToken: 'x-refresh', expires: h.clock.now() + HOUR },
      })
      yield* Deferred.succeed(d, failure(h.clock, 'terminal'))
      yield* Fiber.join(pending)
      expect(h.store.record?.needsReauth).toBeUndefined()
      expect(h.stored().token).toBe('x-access')
    }),
  )

  it.effect('keeps a refresh result when only an alternate was filed during the call', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 2000 })
      yield* due(h, { source: 'refresh', chainOriginExpires: h.clock.now() + 2 * HOUR })
      const d = h.tokens.deferRefresh()
      const pending = yield* Effect.forkChild(h.get())
      yield* h.tokens.waitForCalls(1)
      yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, accessToken: 'late', refreshToken: 'late-refresh', expires: h.clock.now() + HOUR },
      })
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))
      expect(yield* Fiber.join(pending)).toMatchObject({ status: 'ok', session: { accessToken: 'access-2' } })
    }),
  )

  it.effect('discards a result when the shop is destroyed during the call', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 2000 })
      yield* due(h)
      const d = h.tokens.deferRefresh()
      const pending = yield* Effect.forkChild(h.get())
      yield* h.tokens.waitForCalls(1)
      expect(yield* h.core.destroy({ shop: SHOP })).toEqual({ status: 'deleted' })
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-2' }))
      expect(yield* Fiber.join(pending)).toEqual({ status: 'none' })
      expect(h.store.record).toBeUndefined()
      expect(h.alarm.at).toBeNull()
    }),
  )

  it.effect('starts over when a token replacement races the decryption', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      // Only the token call decrypts alternates (DESIGN §6.1 step 2), so the exchange lands during its decryption.
      yield* due(h, { source: 'refresh', chainOriginExpires: h.clock.now(), alternates: ['a1'] })
      let raced = false
      h.keyring.during = (op, aad) => {
        if (raced || op !== 'open' || aad !== `${SHOP}|alternate`) {
          return undefined
        }
        raced = true
        return h.core
          .putSession({
            shop: SHOP,
            session: { shop: SHOP, accessToken: 'x-access', refreshToken: 'x-refresh', expires: h.clock.now() + MIN },
          })
          .pipe(Effect.asVoid, Effect.orDie)
      }
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: 'access-2' } })
      expect(raced).toBe(true)
      expect(h.tokens.calls.map((c) => c.token)).toEqual(['x-refresh'])
      yield* settle()
    }),
  )
})

describe('crypto races', () => {
  it.effect('re-probes when a token replacement lands while a putSession decrypts', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ expires: h.clock.now() + 30 * MIN })
      h.keyring.unknownKids.add('kid-a')
      h.keyring.currentKid = 'kid-b'
      const newer = {
        shop: SHOP,
        accessToken: 'x-access-2',
        refreshToken: 'x-refresh-2',
        expires: h.clock.now() + 2 * HOUR,
      }
      const older = {
        shop: SHOP,
        accessToken: 'x-access-1',
        refreshToken: 'x-refresh-1',
        expires: h.clock.now() + HOUR,
      }
      let raced = false
      h.keyring.during = (op, aad) => {
        // The older put probing the unreadable record (it seals the incoming values first).
        if (raced || op !== 'open' || aad !== `${SHOP}|token`) {
          return undefined
        }
        raced = true
        return h.core.putSession({ shop: SHOP, session: newer }).pipe(
          Effect.tap((result) => Effect.sync(() => expect(result).toEqual({ status: 'stored' }))),
          Effect.asVoid,
          Effect.orDie,
        )
      }
      expect(yield* h.core.putSession({ shop: SHOP, session: older })).toEqual({ status: 'merged' })
      expect(raced).toBe(true)
      expect(h.stored()).toMatchObject({ token: 'x-access-2', refresh: 'x-refresh-2', alternates: ['x-refresh-1'] })
    }),
  )

  it.effect('re-reads when a token replacement lands while getSession decrypts', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ source: 'refresh', chainOriginExpires: h.clock.now() })
      h.keyring.delay = Effect.suspend(() => {
        h.keyring.delay = undefined
        return h.core
          .putSession({
            shop: SHOP,
            session: { shop: SHOP, accessToken: 'x-access', refreshToken: 'x-refresh', expires: h.clock.now() + HOUR },
          })
          .pipe(Effect.asVoid, Effect.orDie)
      })
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: 'x-access' } })
    }),
  )
})

describe('reports never carry secrets', () => {
  it.effect('across successes, failures, quarantine and unreadable records', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: true })
      yield* due(h, { alternates: ['alt-secret'] })
      // The primary is rejected and the alternate wins, with a response missing fields.
      h.tokens.onRefresh(
        failure(h.clock, 'terminal'),
        success(h.clock, { access: 'access-secret-2', refresh: null, expiresIn: null, refreshExpiresIn: null }),
      )
      yield* h.get()
      h.clock.advance(2 * HOUR)
      h.tokens.onRefresh(failure(h.clock, 'transient', { code: 'timeout', ambiguous: true }))
      yield* h.get()
      // Another exchange's refresh token is filed, then every token is rejected.
      h.store.record = {
        ...h.store.record!,
        alternates: [{ refresh: yield* h.sealed('alt-secret-3', 'alternate'), fp: yield* fp('alt-secret-3') }],
      }
      h.clock.advance(HOUR)
      h.tokens.onRefresh(failure(h.clock, 'terminal'), failure(h.clock, 'terminal'))
      yield* h.core.alarm
      expect(h.tokens.calls.map((c) => c.token)).toEqual([
        'refresh-1',
        'alt-secret',
        'alt-secret',
        'alt-secret',
        'alt-secret-3',
      ])
      expect(h.store.record?.needsReauth?.reason).toBe('refresh_rejected')
      h.keyring.unknownKids.add('kid-a')
      yield* h.get()
      yield* h.core.describe({ shop: SHOP })
      const everything = JSON.stringify(h.reports.map((r) => [r.message, r.context, r.name])) + h.logs.join('\n')
      expect(h.reports.length).toBeGreaterThan(2)
      for (const secret of ['access-1', 'refresh-1', 'alt-secret', 'alt-secret-3', 'access-secret-2', CRED_FP]) {
        expect(everything).not.toContain(secret)
      }
    }),
  )
})
