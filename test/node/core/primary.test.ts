import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber } from 'effect'

import { DAY, HOUR, MIN, SHOP, failure, fp, makeHarness, minted } from './fakes.js'
import type { Harness, HarnessOptions } from './fakes.js'

const APP_TOKEN = 'primary-app-token-1'
const APP_TOKEN_2 = 'primary-app-token-2'

// DESIGN.md §6.10–§6.11.
const SECOND = 1000
/** A first rejected mint is held this long. */
const MINT_REJECTED_HOLD = 10 * MIN
/** A shop refused (or quarantined) this long is wiped by its alarm. */
const QUARANTINE_GC = 90 * DAY
/** The cache renews this long before it expires, at random. */
const RENEW_JITTER = { min: 180 * SECOND, max: 480 * SECOND }

const primaryHarness = (extra: HarnessOptions = {}) =>
  makeHarness({ appTokens: true, appTokenMode: 'primary', ...extra })

/** The OAuth install's write: the record (and marker) a shop must have before anything is minted for it. */
const install = Effect.fnUntraced(function* (h: Harness, scope = 'read_products') {
  const result = yield* h.core.putSession({
    shop: SHOP,
    session: { shop: SHOP, accessToken: 'oauth-access', expires: h.clock.now() + HOUR, scope },
  })
  expect(result).toEqual({ status: 'stored' })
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

/** A cached app token, as a mint would have stored it. */
const seedCache = Effect.fnUntraced(function* (
  h: Harness,
  token: string,
  fields: { expires?: number; renewAfter?: number; fps?: Array<string> } = {},
) {
  const expires = fields.expires ?? h.clock.now() + HOUR
  return yield* h.seed({
    source: 'app_token',
    token,
    refresh: null,
    expires,
    renewAfter: fields.renewAfter ?? expires - 5 * MIN,
    signingKid: 'sig-kid-1',
    pairObtainedAt: expires - HOUR,
    scope: 'read_products',
    appTokenFps: fields.fps ?? [yield* fp(token)],
  })
})

describe('app-token primary mode (§6.11)', () => {
  it.effect('mints on a cache miss and serves the library and app callers the same token', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN, { scope: 'read_products' }))

      const library = yield* h.get()
      expect(library).toMatchObject({
        status: 'ok',
        source: 'app_token',
        session: { shop: SHOP, accessToken: APP_TOKEN, scope: 'read_products' },
      })
      expect(yield* h.get(undefined, 'app')).toMatchObject({ session: { accessToken: APP_TOKEN } })
      expect(h.appTokens!.calls).toEqual([SHOP])
      expect(h.tokens.calls).toEqual([])
      expect(h.store.record).toMatchObject({
        source: 'app_token',
        signingKid: 'sig-kid-1',
        scope: 'read_products',
      })
      // Renewed within Shopify's recommended window before expiry.
      const { expires, renewAfter } = h.store.record!
      expect(expires).toBe(h.clock.now() + 3_599_000)
      expect(renewAfter).toBeGreaterThanOrEqual(expires! - RENEW_JITTER.max)
      expect(renewAfter).toBeLessThanOrEqual(expires! - RENEW_JITTER.min)
      expect(h.marker()).toBeDefined()
    }),
  )

  it.effect('reuses the cache until renewAfter, then remints', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      const expires = h.clock.now() + HOUR
      yield* h.seed({
        source: 'app_token',
        token: APP_TOKEN,
        refresh: null,
        expires,
        renewAfter: h.clock.now() + 10 * MIN,
        signingKid: 'sig-kid-1',
        scope: 'read_products',
        appTokenFps: [yield* fp(APP_TOKEN)],
      })

      expect(yield* h.get()).toMatchObject({ session: { accessToken: APP_TOKEN } })
      expect(h.appTokens!.calls).toEqual([])

      h.clock.advance(11 * MIN)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN_2))
      expect(yield* h.get()).toMatchObject({ session: { accessToken: APP_TOKEN_2 } })
      expect(h.appTokens!.calls).toEqual([SHOP])
    }),
  )

  it.effect('ignores a legacy refresh-token row and overwrites it with a fresh app token', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* h.seed({ token: 'old-access', refresh: 'old-refresh', source: 'exchange' })
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))

      expect(yield* h.get()).toMatchObject({ source: 'app_token', session: { accessToken: APP_TOKEN } })
      expect(h.store.record).toMatchObject({ source: 'app_token', signingKid: 'sig-kid-1' })
      expect(h.store.record).not.toHaveProperty('refresh')
    }),
  )

  it.effect('returns the still-valid cache when a remint fails inside the pre-expiry window', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      const expires = h.clock.now() + 20 * MIN
      yield* h.seed({
        source: 'app_token',
        token: APP_TOKEN,
        refresh: null,
        expires,
        renewAfter: h.clock.now() - 1,
        signingKid: 'sig-kid-1',
        appTokenFps: [yield* fp(APP_TOKEN)],
      })
      // Initial attempt + 3 retries.
      h.appTokens!.onMint(
        failure(h.clock, 'transient'),
        failure(h.clock, 'transient'),
        failure(h.clock, 'transient'),
        failure(h.clock, 'transient'),
      )

      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: APP_TOKEN } })
      expect(h.appTokens!.calls).toHaveLength(4)
    }),
  )

  it.effect('does not serve the cache in its last 5 s when a remint fails', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* seedCache(h, APP_TOKEN, { expires: h.clock.now() + 5 * SECOND, renewAfter: h.clock.now() - MIN })
      h.appTokens!.onMint(...Array.from({ length: 4 }, () => failure(h.clock, 'transient')))
      expect(yield* h.get()).toMatchObject({ status: 'tokenless', reason: 'token_endpoint' })
    }),
  )

  it.effect('serves a cache minted under another signing key unless strictSigningKid is set', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* h.seed({
        source: 'app_token',
        token: APP_TOKEN,
        refresh: null,
        expires: h.clock.now() + HOUR,
        renewAfter: h.clock.now() + 30 * MIN,
        signingKid: 'old-kid',
        appTokenFps: [yield* fp(APP_TOKEN)],
      })
      expect(yield* h.get()).toMatchObject({ session: { accessToken: APP_TOKEN } })
      expect(h.appTokens!.calls).toEqual([])
    }),
  )

  it.effect('does not retry 4xx mint failures', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(failure(h.clock, 'terminal', { code: 'invalid_client', status: 401 }))
      expect(yield* h.get()).toMatchObject({ status: 'needs_reauth', reason: 'app_token_rejected' })
      expect(h.appTokens!.calls).toHaveLength(1)
    }),
  )

  it.effect('invalidateAndRefresh remints when the failed token still matches', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN), minted(h.clock, APP_TOKEN_2))
      yield* h.get()

      const result = yield* h.core.invalidateAndRefresh({ shop: SHOP, failedAccessToken: APP_TOKEN })
      expect(result).toMatchObject({
        status: 'refreshed',
        session: { accessToken: APP_TOKEN_2 },
      })
      expect(h.appTokens!.calls).toHaveLength(2)
    }),
  )

  it.effect('invalidateAndRefresh ignores a stale failed token after another request already refreshed', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN), minted(h.clock, APP_TOKEN_2))
      yield* h.get()
      yield* h.core.invalidateAndRefresh({ shop: SHOP, failedAccessToken: APP_TOKEN })

      expect(yield* h.core.invalidateAndRefresh({ shop: SHOP, failedAccessToken: APP_TOKEN })).toEqual({
        status: 'ignored_stale',
      })
      expect(h.appTokens!.calls).toHaveLength(2)
    }),
  )

  it.effect('strictSigningKid remints immediately after a key roll', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness({ strictSigningKid: true })
      yield* h.seed({
        source: 'app_token',
        token: APP_TOKEN,
        refresh: null,
        expires: h.clock.now() + HOUR,
        renewAfter: h.clock.now() + 30 * MIN,
        signingKid: 'old-kid',
        appTokenFps: [yield* fp(APP_TOKEN)],
      })
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN_2))
      expect(yield* h.get()).toMatchObject({ session: { accessToken: APP_TOKEN_2 } })
      expect(h.store.record?.signingKid).toBe('sig-kid-1')
    }),
  )

  it.effect('putSession of an OAuth exchange only marks the shop installed; the next load mints', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      const result = yield* h.core.putSession({
        shop: SHOP,
        session: {
          shop: SHOP,
          accessToken: 'oauth-access',
          refreshToken: 'oauth-refresh',
          expires: h.clock.now() + HOUR,
          refreshTokenExpires: h.clock.now() + 90 * DAY,
          scope: 'read_products',
        },
      })
      expect(result).toEqual({ status: 'stored' })
      expect(h.store.record).toMatchObject({ source: 'exchange', scope: 'read_products' })
      expect(h.store.record).not.toHaveProperty('refresh')
      expect(h.store.record).not.toHaveProperty('token')

      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      expect(yield* h.get()).toMatchObject({ source: 'app_token', session: { accessToken: APP_TOKEN } })
    }),
  )

  it.effect('coalesces concurrent mints into a single flight', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness({ callerWaitMs: 5000 })
      yield* install(h)
      const deferred = h.appTokens!.deferMint()
      const first = yield* Effect.forkChild(h.get())
      yield* h.appTokens!.waitForCalls(1)
      // The second caller finds the shop without a cache while the mint is out.
      const read = nextRecordRead(h)
      const second = yield* Effect.forkChild(h.get(undefined, 'app'))
      yield* read
      yield* Deferred.succeed(deferred, minted(h.clock, APP_TOKEN))
      expect(yield* Fiber.join(first)).toMatchObject({ session: { accessToken: APP_TOKEN } })
      expect(yield* Fiber.join(second)).toMatchObject({ session: { accessToken: APP_TOKEN } })
      expect(h.appTokens!.calls).toHaveLength(1)
    }),
  )
})

describe('app-token primary mode: review regressions', () => {
  it.effect('a destroy during an in-flight mint is not undone', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness({ callerWaitMs: 5000 })
      yield* install(h)
      const pending = h.appTokens!.deferMint()
      const get = yield* Effect.forkChild(h.get())
      yield* h.appTokens!.waitForCalls(1)
      expect(yield* h.core.destroy({ shop: SHOP })).toEqual({ status: 'deleted' })
      yield* Deferred.succeed(pending, minted(h.clock, APP_TOKEN))
      expect(yield* Fiber.join(get)).toEqual({ status: 'none' })
      yield* h.drain
      expect(h.store.record).toBeUndefined()
      expect(h.marker()).toBeUndefined()
    }),
  )

  it.effect('a late 401 write-back of an older app token leaves the current one alone', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* seedCache(h, APP_TOKEN_2, { fps: [yield* fp(APP_TOKEN_2), yield* fp(APP_TOKEN)] })
      const result = yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, scope: 'read_products' },
        issued: { tokenFp: yield* fp(APP_TOKEN) },
      })
      expect(result).toEqual({ status: 'merged' })
      expect(h.store.record).not.toHaveProperty('tokenInvalid')
      expect(yield* h.get()).toMatchObject({ session: { accessToken: APP_TOKEN_2 } })
    }),
  )

  it.effect('a 401 write-back of the current app token clears its window', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* seedCache(h, APP_TOKEN)
      const result = yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP },
        issued: { tokenFp: yield* fp(APP_TOKEN) },
      })
      expect(result).toEqual({ status: 'merged' })
      expect(h.store.record).toMatchObject({ tokenInvalid: true, renewAfter: 0 })
    }),
  )

  it.effect('an untagged copy of an older app token does not replace the cache', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* seedCache(h, APP_TOKEN_2, { fps: [yield* fp(APP_TOKEN_2), yield* fp(APP_TOKEN)] })
      const deletes = h.alarm.deletes
      const result = yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, accessToken: APP_TOKEN, scope: 'read_products' },
      })
      expect(result).toEqual({ status: 'merged' })
      expect(h.stored().token).toBe(APP_TOKEN_2)
      expect(h.store.record).toMatchObject({ source: 'app_token' })
      expect(h.alarm.deletes).toBe(deletes)
    }),
  )

  it.effect('honours minValidityMs: remints a cache that would not last that long', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* seedCache(h, APP_TOKEN, { expires: h.clock.now() + 4 * MIN, renewAfter: h.clock.now() + MIN })
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN_2))
      expect(yield* h.get(30 * MIN)).toMatchObject({ session: { accessToken: APP_TOKEN_2 } })
      // The new token covers it, so it is served from cache.
      expect(yield* h.get(30 * MIN)).toMatchObject({ session: { accessToken: APP_TOKEN_2 } })
      expect(h.appTokens!.calls).toHaveLength(1)
    }),
  )

  it.effect('serves a token shorter-lived than the jitter from cache for the first half of its life', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN, { expiresIn: 120 }))
      yield* h.get()
      expect(h.store.record!.renewAfter).toBeGreaterThan(h.clock.now())
      expect(yield* h.get()).toMatchObject({ session: { accessToken: APP_TOKEN } })
      expect(h.appTokens!.calls).toHaveLength(1)
    }),
  )

  it.effect('rollover remints the cache, and answers current for one minted since', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* seedCache(h, APP_TOKEN)
      h.keyring.currentKid = 'kid-b'
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN_2))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({
        status: 'rolled',
        source: 'app_token',
      })
      expect(h.store.record!.token!.kid).toBe('kid-b')
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({ status: 'current' })
    }),
  )

  it.effect('rollover reports a rejected mint, then holds it', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(failure(h.clock, 'terminal', { code: 'invalid_client' }))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({
        status: 'rejected',
        reason: 'app_token_rejected',
      })
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toMatchObject({
        status: 'needs_reauth',
        reason: 'app_token_rejected',
      })
    }),
  )

  it.effect('never mints for a shop without a record', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      expect(yield* h.get()).toEqual({ status: 'none' })
      expect(yield* h.core.invalidateAndRefresh({ shop: SHOP })).toMatchObject({
        status: 'failed',
        code: 'not_installed',
      })
      expect(h.store.record).toBeUndefined()
      expect(h.marker()).toBeUndefined()
    }),
  )

  it.effect('a rejected mint does not keep a destroy from deleting the record', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      const uninstalledAt = h.clock.now()
      h.clock.advance(5 * MIN)
      h.appTokens!.onMint(failure(h.clock, 'terminal', { code: 'invalid_client' }))
      expect(yield* h.get()).toMatchObject({ status: 'needs_reauth' })
      expect(yield* h.core.destroy({ shop: SHOP, uninstalledAt })).toEqual({ status: 'deleted' })
    }),
  )

  it.effect('invalidateAndRefresh honours a stored rejection and the transient backoff', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(failure(h.clock, 'terminal', { code: 'invalid_client' }))
      yield* h.get()
      expect(yield* h.core.invalidateAndRefresh({ shop: SHOP })).toEqual({
        status: 'failed',
        kind: 'terminal',
        code: 'invalid_client',
      })
      expect(h.appTokens!.calls).toHaveLength(1)

      const t = yield* primaryHarness()
      yield* install(t)
      t.appTokens!.onMint(failure(t.clock, 'shop_unavailable', { code: 'http_402' }))
      expect(yield* t.core.invalidateAndRefresh({ shop: SHOP })).toEqual({
        status: 'failed',
        kind: 'shop_unavailable',
        code: 'http_402',
      })
      expect(yield* t.core.invalidateAndRefresh({ shop: SHOP })).toEqual({
        status: 'failed',
        kind: 'shop_unavailable',
        code: 'http_402',
      })
      expect(t.appTokens!.calls).toHaveLength(1)
    }),
  )

  it.effect('reports the code of the failure at hand, not an earlier one', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(...Array.from({ length: 4 }, () => failure(h.clock, 'transient', { code: 'http_503' })))
      expect(yield* h.core.invalidateAndRefresh({ shop: SHOP })).toMatchObject({ code: 'http_503', kind: 'transient' })
      h.clock.advance(2 * MIN)
      h.appTokens!.onMint(failure(h.clock, 'terminal', { code: 'invalid_client' }))
      expect(yield* h.core.invalidateAndRefresh({ shop: SHOP })).toEqual({
        status: 'failed',
        kind: 'terminal',
        code: 'invalid_client',
      })
    }),
  )

  it.effect('invalidateAndRefresh that joins a mint which fails reports the failure', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness({ callerWaitMs: 5000 })
      yield* install(h)
      const pending = h.appTokens!.deferMint()
      const get = yield* Effect.forkChild(h.get())
      yield* h.appTokens!.waitForCalls(1)
      // invalidateAndRefresh finds the shop without a cache while the mint is out.
      const read = nextRecordRead(h)
      const invalidate = yield* Effect.forkChild(h.core.invalidateAndRefresh({ shop: SHOP }))
      yield* read
      yield* Deferred.succeed(pending, failure(h.clock, 'terminal', { code: 'invalid_client' }))
      expect(yield* Fiber.join(get)).toMatchObject({ status: 'needs_reauth' })
      expect(yield* Fiber.join(invalidate)).toEqual({ status: 'failed', kind: 'terminal', code: 'invalid_client' })
      expect(h.appTokens!.calls).toHaveLength(1)
    }),
  )

  it.effect.each<[string, { code: string; status: number; retryAfterMs?: number }]>([
    ['a 429 with Retry-After', { code: 'http_429', status: 429, retryAfterMs: 30_000 }],
    ['a challenge', { code: 'challenge', status: 403 }],
    ['a 408', { code: 'http_408', status: 408 }],
  ])('does not retry %s', ([_name, fields]) =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(failure(h.clock, 'transient', fields))
      expect(yield* h.get()).toMatchObject({ status: 'tokenless', reason: 'token_endpoint' })
      expect(h.appTokens!.calls).toHaveLength(1)
    }),
  )

  it.effect('the alarm takes back a marker it wrote for a record destroyed meanwhile', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* seedCache(h, APP_TOKEN)
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      const put = h.registry.put.bind(h.registry)
      let raced = false
      h.registry.put = async (key, value, options) => {
        await put(key, value, options)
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

  it.effect('re-encrypts off the request path: a failed reseal still answers', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* seedCache(h, APP_TOKEN)
      h.keyring.currentKid = 'kid-b'
      h.store.failPut = new Error('storage down')
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: APP_TOKEN } })
      yield* h.drain
      h.store.failPut = undefined
      expect(yield* h.get()).toMatchObject({ status: 'ok' })
      yield* h.drain
      expect(h.store.record!.token!.kid).toBe('kid-b')
    }),
  )

  it.effect('writes the marker on the first cache only, not on every remint', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN), minted(h.clock, APP_TOKEN_2))
      yield* h.get()
      const markerPuts = () => h.registry.ops.filter((op) => op.op === 'put').length
      const after = markerPuts()
      h.clock.advance(HOUR)
      expect(yield* h.get()).toMatchObject({ session: { accessToken: APP_TOKEN_2 } })
      expect(markerPuts()).toBe(after)
    }),
  )
})

describe('app-token primary mode: second review regressions', () => {
  it.effect(
    'an exchange after a rejected mint keeps the hold, shortened, instead of reminting on every admin load',
    () =>
      Effect.gen(function* () {
        const h = yield* primaryHarness()
        yield* install(h)
        h.appTokens!.onMint(failure(h.clock, 'terminal', { code: 'invalid_client', status: 401 }))
        expect(yield* h.get()).toMatchObject({ status: 'needs_reauth', reason: 'app_token_rejected' })
        // authenticate.admin exchanges because loadSession found nothing, many times over.
        for (let i = 0; i < 3; i++) {
          yield* h.core.putSession({
            shop: SHOP,
            session: { shop: SHOP, accessToken: `oauth-${i}`, expires: h.clock.now() + HOUR },
          })
          expect(yield* h.get()).toMatchObject({ status: 'needs_reauth', reason: 'app_token_rejected' })
        }
        expect(h.appTokens!.calls).toHaveLength(1)
        expect(h.reports.filter((r) => r.context.op === 'mint')).toHaveLength(1)
        // The cause was fixed (the JWK registered): within MINT_REJECTED_HOLD the next load mints.
        h.clock.advance(MINT_REJECTED_HOLD)
        h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
        expect(yield* h.get()).toMatchObject({ status: 'ok', source: 'app_token' })
        expect(h.store.record?.mintRejected).toBeUndefined()
      }),
  )

  it.effect('a 429 that lands after an exchange still holds Retry-After instead of reminting at once', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness({ callerWaitMs: 5000 })
      yield* install(h)
      const pending = h.appTokens!.deferMint()
      const get = yield* Effect.forkChild(h.get())
      yield* h.appTokens!.waitForCalls(1)
      // An exchange lands while the mint is out: the record's version moves.
      yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, accessToken: 'oauth-1', expires: h.clock.now() + HOUR },
      })
      yield* Deferred.succeed(
        pending,
        failure(h.clock, 'transient', { code: 'http_429', status: 429, retryAfterMs: 2 * MIN }),
      )
      expect(yield* Fiber.join(get)).toMatchObject({ status: 'tokenless', reason: 'token_endpoint' })
      expect(yield* h.get()).toMatchObject({ status: 'tokenless', reason: 'token_endpoint' })
      expect(h.appTokens!.calls).toHaveLength(1)
      h.clock.advance(2 * MIN)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      expect(yield* h.get()).toMatchObject({ status: 'ok', source: 'app_token' })
      expect(h.appTokens!.calls).toHaveLength(2)
    }),
  )

  it.effect('answers tokenless(import_failed), not none, when the lazy legacy import throws', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness({ legacy: true })
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-token']])
      h.legacyKv!.failNext = { op: 'get', error: new Error('kv down') }
      expect(yield* h.get(undefined, 'app')).toEqual({ status: 'tokenless', reason: 'import_failed' })
      expect(h.appTokens!.calls).toHaveLength(0)
    }),
  )

  it.effect('the install stub is not a legacy record: describes ok, and its alarm deletes a legacy KV copy', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness({ legacy: true })
      yield* install(h)
      expect(yield* h.core.describe({ shop: SHOP })).toMatchObject({ state: 'ok', exists: true })
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-token']])
      yield* h.core.alarm
      expect(h.legacyKv!.data.has(`offline_${SHOP}`)).toBe(false)
    }),
  )

  it.effect('an exchange over an imported legacy row deletes its KV copy', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness({ legacy: true })
      yield* h.seedLegacy()
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-1']])
      yield* install(h)
      expect(h.legacyKv!.data.has(`offline_${SHOP}`)).toBe(false)
    }),
  )

  it.effect('serves a still-valid cached token while a mint is held rejected', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      const now = h.clock.now()
      yield* seedCache(h, APP_TOKEN, { expires: now + 4 * MIN, renewAfter: now - MIN })
      h.appTokens!.onMint(failure(h.clock, 'terminal', { code: 'invalid_assertion', status: 400 }))
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: APP_TOKEN } })
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: APP_TOKEN } })
      expect(h.appTokens!.calls).toHaveLength(1)
      h.clock.advance(4 * MIN)
      expect(yield* h.get()).toMatchObject({ status: 'needs_reauth', reason: 'app_token_rejected' })
    }),
  )

  it.effect('stores no rejection for a mint that never left: tokenless, retried after the backoff', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(failure(h.clock, 'configuration', { code: 'sign_failed' }))
      expect(yield* h.get()).toMatchObject({ status: 'tokenless', reason: 'token_endpoint' })
      expect(h.store.record?.mintRejected).toBeUndefined()
      expect(yield* h.get()).toMatchObject({ status: 'tokenless' })
      expect(h.appTokens!.calls).toHaveLength(1)
      h.clock.advance(MIN)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      expect(yield* h.get()).toMatchObject({ status: 'ok', source: 'app_token' })
    }),
  )

  it.effect('wipes a shop whose mints have been refused for 90 days, with its marker', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(failure(h.clock, 'terminal', { code: 'invalid_client' }))
      yield* h.get()
      expect(h.alarm.at).toBe(h.clock.now() + QUARANTINE_GC)
      h.clock.advance(QUARANTINE_GC)
      yield* h.core.alarm
      expect(h.store.record).toBeUndefined()
      expect(h.marker()).toBeUndefined()
    }),
  )

  it.effect('wipes a quarantine chain mode left behind after 90 days', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* h.seed({
        needsReauth: { since: h.clock.now() - QUARANTINE_GC, reason: 'refresh_rejected', credFp: 'cred-fp-1' },
      })
      yield* h.core.alarm
      expect(h.store.record).toBeUndefined()
    }),
  )

  it.effect("invalidateAndRefresh('') is a failed token that matches nothing: ignored, the cache kept", () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* h.get()
      expect(yield* h.core.invalidateAndRefresh({ shop: SHOP, failedAccessToken: '' })).toEqual({
        status: 'ignored_stale',
      })
      expect(h.appTokens!.calls).toHaveLength(1)
    }),
  )

  it.effect('recognises an untagged write-back of an app token minted many renewals ago', () =>
    Effect.gen(function* () {
      const h = yield* primaryHarness()
      yield* install(h)
      h.appTokens!.onMint(minted(h.clock, 'app-0'))
      yield* h.get()
      for (let i = 1; i <= 10; i++) {
        h.appTokens!.onMint(minted(h.clock, `app-${i}`))
        yield* h.core.invalidateAndRefresh({ shop: SHOP })
      }
      expect(yield* h.core.putSession({ shop: SHOP, session: { shop: SHOP, accessToken: 'app-0' } })).toEqual({
        status: 'merged',
      })
      expect(h.stored().token).toBe('app-10')
    }),
  )
})

describe('fallback mode after primary mode', () => {
  it.effect('never serves a leftover app-token cache to the library, and marks it invalid on a 401 write-back', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* seedCache(h, APP_TOKEN)
      expect(yield* h.get()).toMatchObject({ status: 'needs_reauth', reason: 'no_refresh_token' })
      const tokenFp = yield* fp(APP_TOKEN)
      expect(
        yield* h.core.putSession({ shop: SHOP, session: { shop: SHOP, accessToken: '' }, issued: { tokenFp } }),
      ).toEqual({ status: 'merged' })
      expect(h.store.record?.tokenInvalid).toBe(true)
    }),
  )
})
