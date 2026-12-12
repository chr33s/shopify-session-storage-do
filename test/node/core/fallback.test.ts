import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber } from 'effect'

import { strip, without } from '../../../src/core/record.js'
import type { GetSessionResult } from '../../../src/types.js'
import { CRED_FP, DAY, HOUR, MIN, SHOP, failure, fp, makeHarness, minted, settle, success } from './fakes.js'
import type { Harness } from './fakes.js'

/** Completes once the stored record has been read `count` more times (arm it before starting the readers). */
function recordReads(h: Harness, count: number): Effect.Effect<void> {
  const done = Deferred.makeUnsafe<void>()
  let left = count
  h.store.beforeGet = () => {
    left--
    if (left === 0) {
      h.store.beforeGet = undefined
      Deferred.doneUnsafe(done, Exit.void)
    }
  }
  return Deferred.await(done)
}

const APP_TOKEN = 'app-token-1'
/** How long a first rejected mint is held (DESIGN.md §6.10). */
const MINT_REJECTED_HOLD = 10 * MIN

/** Waits until `done` holds, letting the core's fibers and background work run meanwhile. */
const until = (done: () => boolean): Effect.Effect<void> =>
  Effect.gen(function* () {
    while (!done()) {
      yield* settle(1)
    }
  })
const QUARANTINE = { since: 0, reason: 'refresh_rejected' as const, credFp: CRED_FP }

const appGet = (h: Harness, minValidityMs?: number) => h.get(minValidityMs, 'app')

/** A quarantined shop: the chain answers needs_reauth under the current credentials. */
function quarantined(h: Harness) {
  return h.seed({ needsReauth: { ...QUARANTINE, since: h.clock.now() - DAY } })
}

const appTokenAnswer = Effect.fnUntraced(function* (token: string, expires: number, scope?: string) {
  return {
    status: 'ok',
    session: strip({ shop: SHOP, accessToken: token, expires, scope }),
    tokenFp: yield* fp(token),
    source: 'app_token',
  } satisfies GetSessionResult
})

describe('fallback: when it is used', () => {
  it.effect('answers an app caller with an app token while the chain is quarantined, leaving the chain alone', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      const seeded = yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN, { scope: 'read_products,write_orders' }))

      expect(yield* appGet(h)).toEqual(
        yield* appTokenAnswer(APP_TOKEN, h.clock.now() + 3_599_000, 'read_products,write_orders'),
      )
      expect(h.appTokens!.calls).toEqual([SHOP])
      expect(h.tokens.calls).toEqual([])
      const record = h.store.record!
      expect(without(without(record, 'fallback'), 'appTokenFps')).toEqual(seeded)
      expect(record.fallback).toEqual({
        token: expect.anything(),
        tokenFp: yield* fp(APP_TOKEN),
        expires: h.clock.now() + 3_599_000,
        scope: 'read_products,write_orders',
        kid: 'sig-kid-1',
        obtainedAt: h.clock.now(),
      })
      expect(h.keyring.peek(record.fallback!.token)).toEqual({ aad: `${SHOP}|fallback`, plaintext: APP_TOKEN })
    }),
  )

  it.effect('never answers the library with one, so its exchange can heal the chain', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* appGet(h)
      expect(yield* h.get()).toEqual({ status: 'needs_reauth', since: h.clock.now() - DAY, reason: 'refresh_rejected' })
      expect(h.appTokens!.calls).toHaveLength(1)
    }),
  )

  it.effect('stands in after the credFp retry of a quarantined chain is rejected (emergency secret revocation)', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* h.seed({ needsReauth: { ...QUARANTINE, credFp: 'old-cred' } })
      h.tokens.onRefresh(failure(h.clock, 'terminal'))
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      expect(yield* appGet(h)).toMatchObject({ status: 'ok', source: 'app_token', session: { accessToken: APP_TOKEN } })
      expect(h.tokens.calls.map((c) => c.kind)).toEqual(['refresh'])
      expect(h.store.record?.needsReauth?.credFp).toBe(CRED_FP)
    }),
  )

  it.effect('stands in when the token endpoint is unavailable and no token can be served', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* h.seed({ expires: h.clock.now() - MIN })
      h.tokens.onRefresh(failure(h.clock, 'transient'))
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      expect(yield* appGet(h)).toMatchObject({ status: 'ok', source: 'app_token' })
      // The chain's failure is recorded as usual; the alarm retries it.
      expect(h.store.record?.failures).toMatchObject({ kind: 'transient', code: 'http_503' })
    }),
  )

  it.effect('stands in for an expired token without a refresh token', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* h.seed({ refresh: null, expires: h.clock.now() - MIN })
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      expect(yield* appGet(h)).toMatchObject({ status: 'ok', source: 'app_token' })
    }),
  )

  it.effect('serves the chain when it can, without minting', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* h.seed()
      const answer = yield* appGet(h)
      expect(answer).toMatchObject({ status: 'ok', session: { accessToken: 'access-1' } })
      expect(answer).not.toHaveProperty('source')
    }),
  )

  it.effect('does not stand in for storage faults: unreadable, unusable legacy, failed import, no record', () =>
    Effect.gen(function* () {
      const unreadable = yield* makeHarness({ appTokens: true })
      yield* unreadable.seed()
      unreadable.keyring.unknownKids.add('kid-a')
      expect(yield* appGet(unreadable)).toMatchObject({ status: 'tokenless', reason: 'unreadable' })

      const legacy = yield* makeHarness({ appTokens: true })
      yield* legacy.seedLegacy({ tokenInvalid: true })
      expect(yield* appGet(legacy)).toMatchObject({ status: 'tokenless', reason: 'legacy_unusable' })

      const importFailed = yield* makeHarness({ appTokens: true, legacy: true })
      importFailed.legacyKv!.failNext = { op: 'get', error: new Error('KV GET failed: 503') }
      expect(yield* appGet(importFailed)).toEqual({ status: 'tokenless', reason: 'import_failed' })

      const none = yield* makeHarness({ appTokens: true })
      expect(yield* appGet(none)).toEqual({ status: 'none' })
      expect(none.store.record).toBeUndefined()
    }),
  )

  it.effect('is off without an app token client', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* quarantined(h)
      expect(yield* appGet(h)).toMatchObject({ status: 'needs_reauth' })
    }),
  )
})

describe('fallback: reuse and expiry', () => {
  it.effect('reuses the stored token while it is valid for minValidity, then mints again', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN, { expiresIn: 3600 }))
      yield* appGet(h)
      h.clock.advance(50 * MIN)
      expect(yield* appGet(h)).toMatchObject({ session: { accessToken: APP_TOKEN } })
      expect(h.appTokens!.calls).toHaveLength(1)

      // 10 min left: below a 20 min minValidity, and soon below the 6 min floor.
      h.appTokens!.onMint(minted(h.clock, 'app-token-2'))
      expect(yield* appGet(h, 20 * MIN)).toMatchObject({ session: { accessToken: 'app-token-2' } })
      h.clock.advance(5 * MIN)
      expect(yield* appGet(h)).toMatchObject({ session: { accessToken: 'app-token-2' } })
      expect(h.appTokens!.calls).toHaveLength(2)
    }),
  )

  it.effect('mints again when the stored token was sealed under a key since dropped', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* appGet(h)
      const record = h.store.record!
      h.store.record = {
        ...record,
        fallback: { ...record.fallback!, token: { ...record.fallback!.token, kid: 'kid-gone' } },
      }
      h.keyring.unknownKids.add('kid-gone')
      h.appTokens!.onMint(minted(h.clock, 'app-token-2'))
      expect(yield* appGet(h)).toMatchObject({ session: { accessToken: 'app-token-2' } })
    }),
  )

  it.effect('defaults a missing expires_in to 30 min and reports it', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN, { expiresIn: null }))
      expect(yield* appGet(h)).toMatchObject({ session: { expires: h.clock.now() + 30 * MIN } })
      expect(h.reports.map((r) => r.context)).toContainEqual({
        shop: SHOP,
        op: 'mint',
        kind: 'success',
        code: 'missing_fields',
        requestId: 'req-mint',
      })
    }),
  )

  it.effect('dates the expiry from when the request was sent', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      const d = h.appTokens!.deferMint()
      const sentAt = h.clock.now()
      const pending = yield* Effect.forkChild(appGet(h))
      yield* h.appTokens!.waitForCalls(1)
      h.clock.advance(100)
      yield* Deferred.succeed(d, { ...minted(h.clock, APP_TOKEN), sentAt })
      expect(yield* Fiber.join(pending)).toMatchObject({ session: { expires: sentAt + 3_599_000 } })
    }),
  )
})

describe('fallback: one call at a time', () => {
  it.effect('lets concurrent app callers share one mint', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      const d = h.appTokens!.deferMint()
      const first = yield* Effect.forkChild(appGet(h))
      yield* h.appTokens!.waitForCalls(1)
      // Two more callers find the shop without a token while the mint is out, so they can only join it.
      const read = recordReads(h, 2)
      const later = yield* Effect.forkChild(Effect.all([appGet(h), appGet(h)], { concurrency: 'unbounded' }))
      yield* read
      yield* Deferred.succeed(d, minted(h.clock, APP_TOKEN))
      for (const answer of [yield* Fiber.join(first), ...(yield* Fiber.join(later))]) {
        expect(answer).toMatchObject({ source: 'app_token' })
      }
      expect(h.appTokens!.calls).toHaveLength(1)
    }),
  )

  it.effect('mints alongside a refresh still in flight, without waiting past the request budget', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true, callerWaitMs: 100 })
      yield* h.seed({ expires: h.clock.now() - MIN })
      const refresh = h.tokens.deferRefresh()
      const mint = h.appTokens!.deferMint()
      // The chain spends the whole budget waiting; the mint starts but isn't waited for: the answer comes while
      // neither call has been answered.
      expect(yield* appGet(h)).toMatchObject({ status: 'tokenless', reason: 'token_endpoint' })
      expect(h.appTokens!.calls).toHaveLength(1)
      // The refresh is rejected and the mint succeeds.
      yield* Deferred.succeed(refresh, failure(h.clock, 'terminal'))
      yield* Deferred.succeed(mint, minted(h.clock, APP_TOKEN))
      yield* h.drain
      expect(yield* appGet(h)).toMatchObject({ source: 'app_token', session: { accessToken: APP_TOKEN } })
    }),
  )

  it.effect('serves the chain when the refresh in flight succeeds during the mint', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true, callerWaitMs: 100 })
      yield* h.seed({ expires: h.clock.now() - MIN })
      const refresh = h.tokens.deferRefresh()
      const mint = h.appTokens!.deferMint()
      yield* appGet(h)
      expect({ refreshes: h.tokens.calls.length, mints: h.appTokens!.calls.length }).toEqual({ refreshes: 1, mints: 1 })
      // The refresh lands first, then the mint.
      yield* Deferred.succeed(refresh, success(h.clock, { access: 'access-2' }))
      yield* until(() => h.stored().token === 'access-2')
      yield* Deferred.succeed(mint, minted(h.clock, APP_TOKEN))
      yield* h.drain
      expect(h.store.record?.fallback).toBeUndefined()
      expect(yield* appGet(h)).toMatchObject({ session: { accessToken: 'access-2' } })
    }),
  )

  it.effect('never makes a library caller, the alarm or a rollover wait on a mint', () =>
    Effect.gen(function* () {
      // A wait this long would outlast the test: these callers answer while the mint is still unanswered.
      const h = yield* makeHarness({ appTokens: true, callerWaitMs: HOUR })
      yield* h.seed({ expires: h.clock.now() - MIN })
      h.tokens.onRefresh(failure(h.clock, 'transient'))
      const mint = h.appTokens!.deferMint()
      const app = yield* Effect.forkChild(appGet(h))
      yield* h.appTokens!.waitForCalls(1)
      // In cooldown, and the mint is no chain call to join: answered at once, no token call.
      expect(yield* h.get()).toMatchObject({ status: 'tokenless', reason: 'token_endpoint' })
      // A rollover makes its own call.
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() + 1 })).toEqual({
        status: 'rolled',
        source: 'refresh',
      })
      expect(app.pollUnsafe()).toBeUndefined()
      yield* Deferred.succeed(mint, minted(h.clock, APP_TOKEN))
      // The rollover healed the chain, so the mint is discarded.
      expect(yield* Fiber.join(app)).toMatchObject({ status: 'ok', session: { accessToken: 'access-2' } })
      expect(h.store.record?.fallback).toBeUndefined()
    }),
  )

  it.effect('discards a mint when the chain changed meanwhile, and serves the new chain', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      const d = h.appTokens!.deferMint()
      const pending = yield* Effect.forkChild(appGet(h))
      yield* h.appTokens!.waitForCalls(1)
      yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, accessToken: 'x-access', refreshToken: 'x-refresh', expires: h.clock.now() + HOUR },
      })
      yield* Deferred.succeed(d, minted(h.clock, APP_TOKEN))
      expect(yield* Fiber.join(pending)).toMatchObject({ status: 'ok', session: { accessToken: 'x-access' } })
      expect(h.store.record?.fallback).toBeUndefined()
    }),
  )
})

describe('fallback: cleared with the chain', () => {
  it.effect('is dropped by an exchange', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* appGet(h)
      yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, accessToken: 'x-access', refreshToken: 'x-refresh', expires: h.clock.now() + HOUR },
      })
      expect(h.store.record?.fallback).toBeUndefined()
      expect(yield* appGet(h)).toMatchObject({ session: { accessToken: 'x-access' } })
    }),
  )

  it.effect('is dropped by a refresh success', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* h.seed({ expires: h.clock.now() - MIN })
      h.tokens.onRefresh(failure(h.clock, 'transient'))
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* appGet(h)
      h.clock.advance(5 * MIN)
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(yield* appGet(h)).toMatchObject({ session: { accessToken: 'access-2' } })
      expect(h.store.record?.fallback).toBeUndefined()
    }),
  )

  it.effect('stays through a quarantine and a failure, which leave the chain in place', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* h.seed({ expires: h.clock.now() - MIN })
      h.tokens.onRefresh(failure(h.clock, 'transient'))
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* appGet(h)
      h.clock.advance(5 * MIN)
      h.tokens.onRefresh(failure(h.clock, 'terminal'))
      expect(yield* appGet(h)).toMatchObject({ source: 'app_token', session: { accessToken: APP_TOKEN } })
      expect(h.store.record?.needsReauth).toBeDefined()
      expect(h.store.record?.fallback).toBeDefined()
    }),
  )

  it.effect('is dropped by reportUnauthorized with its fingerprint, and minted again after a minute', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      const seeded = yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* appGet(h)
      const tokenFp = yield* fp(APP_TOKEN)
      expect(yield* h.core.reportUnauthorized({ shop: SHOP, tokenFp })).toEqual({ status: 'marked' })
      expect(h.store.record).toEqual({ ...seeded, appTokenFps: [tokenFp] })
      expect(yield* h.core.reportUnauthorized({ shop: SHOP, tokenFp })).toEqual({ status: 'ignored_stale' })
      // A new token may be refused the same way: no mint straight away.
      expect(yield* appGet(h)).toMatchObject({ status: 'needs_reauth' })
      h.clock.advance(MIN)
      h.appTokens!.onMint(minted(h.clock, 'app-token-2'))
      expect(yield* appGet(h)).toMatchObject({ session: { accessToken: 'app-token-2' } })
    }),
  )

  it.effect('is deleted by destroy', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* appGet(h)
      expect(yield* h.core.destroy({ shop: SHOP })).toEqual({ status: 'deleted' })
      expect(yield* appGet(h)).toEqual({ status: 'none' })
    }),
  )
})

describe('fallback: failures', () => {
  it.effect('answers as the chain would after a transient failure, and waits a minute before minting again', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      const seeded = yield* quarantined(h)
      h.appTokens!.onMint(failure(h.clock, 'transient'))
      expect(yield* appGet(h)).toMatchObject({ status: 'needs_reauth' })
      expect(h.store.record).toEqual(seeded)
      h.clock.advance(59_000)
      expect(yield* appGet(h)).toMatchObject({ status: 'needs_reauth' })
      expect(h.appTokens!.calls).toHaveLength(1)
      h.clock.advance(1000)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      expect(yield* appGet(h)).toMatchObject({ source: 'app_token' })
    }),
  )

  it.effect('honours a longer Retry-After', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(failure(h.clock, 'transient', { code: 'http_429', status: 429, retryAfterMs: 5 * MIN }))
      yield* appGet(h)
      h.clock.advance(4 * MIN)
      yield* appGet(h)
      expect(h.appTokens!.calls).toHaveLength(1)
      h.clock.advance(MIN)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      expect(yield* appGet(h)).toMatchObject({ source: 'app_token' })
    }),
  )

  it.effect('backs off after a shop_unavailable answer or a thrown error like a transient one', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(failure(h.clock, 'shop_unavailable'), new Error('boom'))
      yield* appGet(h)
      h.clock.advance(MIN)
      yield* appGet(h)
      yield* appGet(h)
      expect(h.appTokens!.calls).toHaveLength(2)
    }),
  )

  it.effect('reports a repeated transient failure once', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(failure(h.clock, 'transient'), failure(h.clock, 'transient'))
      expect(yield* appGet(h)).toMatchObject({ status: 'needs_reauth' })
      h.clock.advance(MIN)
      expect(yield* appGet(h)).toMatchObject({ status: 'needs_reauth' })
      expect(h.appTokens!.calls).toHaveLength(2)
      expect(h.reports.map((r) => r.context)).toEqual([
        { shop: SHOP, op: 'mint', kind: 'transient', code: 'http_503', status: 503, requestId: 'req-fail' },
      ])
    }),
  )

  it.effect(
    'stops after a terminal answer, reporting it with status and code, holding off longer while it repeats',
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ appTokens: true })
        yield* quarantined(h)
        h.appTokens!.onMint(failure(h.clock, 'terminal', { code: 'invalid_client', status: 401 }))
        expect(yield* appGet(h)).toMatchObject({ status: 'needs_reauth' })
        const first = h.clock.now()
        h.clock.advance(MINT_REJECTED_HOLD - MIN)
        expect(yield* appGet(h)).toMatchObject({ status: 'needs_reauth' })
        expect(h.appTokens!.calls).toHaveLength(1)
        expect(h.reports.map((r) => r.context)).toEqual([
          { shop: SHOP, op: 'mint', kind: 'terminal', code: 'invalid_client', status: 401, requestId: 'req-fail' },
        ])
        expect(yield* h.core.describe({ shop: SHOP })).toMatchObject({
          mintRejected: { kid: 'sig-kid-1', since: first, retryAt: first + MINT_REJECTED_HOLD },
        })
        // Refused again: the hold is 4× longer.
        h.clock.advance(MIN)
        h.appTokens!.onMint(failure(h.clock, 'terminal', { code: 'invalid_client', status: 401 }))
        yield* appGet(h)
        expect(h.appTokens!.calls).toHaveLength(2)
        expect(h.store.record?.mintRejected).toMatchObject({
          first,
          count: 2,
          retryAt: h.clock.now() + 4 * MINT_REJECTED_HOLD,
        })
        h.clock.advance(4 * MINT_REJECTED_HOLD)
        h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
        expect(yield* appGet(h)).toMatchObject({ source: 'app_token' })
        expect(h.store.record?.mintRejected).toBeUndefined()
      }),
  )

  it.effect('holds a repeated rejection for at most a day', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      for (let i = 0; i < 8; i++) {
        h.appTokens!.onMint(failure(h.clock, 'terminal'))
        yield* appGet(h)
        h.clock.advance(DAY)
      }
      expect(h.appTokens!.calls).toHaveLength(8)
      expect(h.store.record?.mintRejected?.retryAt).toBe(h.store.record!.mintRejected!.since + DAY)
    }),
  )

  it.effect('keeps the terminal stop across an eviction', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(failure(h.clock, 'terminal'))
      yield* appGet(h)
      const fresh = yield* h.newCore()
      expect(yield* fresh.getSession({ shop: SHOP, caller: 'app' })).toMatchObject({ status: 'needs_reauth' })
      expect(h.appTokens!.calls).toHaveLength(1)
      expect(h.reports.filter((r) => r.context.op === 'mint')).toHaveLength(1)
    }),
  )

  it.effect('treats a configuration answer from Shopify (a redirect) like a terminal one', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(failure(h.clock, 'configuration', { code: 'redirect', status: 302 }))
      yield* appGet(h)
      h.clock.advance(MINT_REJECTED_HOLD - MIN)
      yield* appGet(h)
      expect(h.appTokens!.calls).toHaveLength(1)
      expect(h.reports[0]?.context).toMatchObject({ op: 'mint', kind: 'terminal', code: 'redirect' })
    }),
  )

  it.effect('stores no rejection for a mint that never left (a key that cannot sign): it is held in memory', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(failure(h.clock, 'configuration', { code: 'sign_failed' }))
      yield* appGet(h)
      expect(h.store.record?.mintRejected).toBeUndefined()
      expect(h.reports[0]?.context).toMatchObject({ op: 'mint', kind: 'configuration', code: 'sign_failed' })
      yield* appGet(h)
      expect(h.appTokens!.calls).toHaveLength(1)
      h.clock.advance(MIN)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      expect(yield* appGet(h)).toMatchObject({ source: 'app_token' })
    }),
  )

  it.effect('lifts the terminal stop when the signing key changes (a new deploy)', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(failure(h.clock, 'terminal'))
      yield* appGet(h)
      h.appTokens!.kid = 'sig-kid-2'
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      const fresh = yield* h.newCore()
      expect(yield* fresh.getSession({ shop: SHOP, caller: 'app' })).toMatchObject({ source: 'app_token' })
    }),
  )

  it.effect("lifts the terminal stop when the chain's tokens are replaced", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(failure(h.clock, 'terminal'))
      yield* appGet(h)
      // A reinstall's exchange, whose pair then turns out unusable.
      yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, accessToken: 'x-access', refreshToken: 'x-refresh', expires: h.clock.now() - MIN },
      })
      h.tokens.onRefresh(failure(h.clock, 'transient'))
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      expect(yield* appGet(h)).toMatchObject({ source: 'app_token' })
    }),
  )
})

describe('fallback: never the chain', () => {
  it.effect('ignores an untagged copy of the app token instead of letting it replace the chain', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      const answer = yield* appGet(h)
      const before = structuredClone(h.store.record)
      // e.g. a cloned Session (the tag is lost) written back through storeSession.
      const session = { shop: SHOP, accessToken: APP_TOKEN, expires: h.clock.now() + HOUR, scope: 'read_products' }
      expect(yield* h.core.putSession({ shop: SHOP, session })).toEqual({ status: 'merged' })
      expect(h.store.record).toEqual(before)
      expect(yield* h.get()).toMatchObject({ status: 'needs_reauth' })
      expect(answer).toMatchObject({ source: 'app_token' })
    }),
  )

  it.effect("drops the app token on the library's 401 write-back, and keeps it on a plain write-back", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* appGet(h)
      const issued = { tokenFp: yield* fp(APP_TOKEN) }
      const back = { shop: SHOP, accessToken: APP_TOKEN, scope: 'write_everything' }
      expect(yield* h.core.putSession({ shop: SHOP, session: back, issued })).toEqual({ status: 'merged' })
      expect(h.store.record?.fallback).toBeDefined()
      expect(h.store.record?.scope).toBeUndefined()
      expect(yield* h.core.putSession({ shop: SHOP, session: { shop: SHOP }, issued })).toEqual({ status: 'merged' })
      expect(h.store.record?.fallback).toBeUndefined()
      expect(h.store.record?.tokenInvalid).toBeUndefined()
    }),
  )

  it.effect('does not serve a token minted with another signing key', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* appGet(h)
      h.appTokens!.kid = 'sig-kid-2'
      h.appTokens!.onMint(minted(h.clock, 'app-token-2'))
      expect(yield* appGet(h)).toMatchObject({ session: { accessToken: 'app-token-2' } })
      expect(h.store.record?.fallback?.kid).toBe('sig-kid-2')
    }),
  )

  it.effect('answers none when the shop is destroyed during the mint', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      const mint = h.appTokens!.deferMint()
      const pending = yield* Effect.forkChild(appGet(h))
      yield* h.appTokens!.waitForCalls(1)
      yield* h.core.destroy({ shop: SHOP })
      yield* Deferred.succeed(mint, minted(h.clock, APP_TOKEN))
      expect(yield* Fiber.join(pending)).toEqual({ status: 'none' })
      expect(h.store.record).toBeUndefined()
    }),
  )

  it.effect('serves a token shorter-lived than minValidity for the first half of its life', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN, { expiresIn: 30 * 60 }))
      expect(yield* appGet(h, 40 * MIN)).toMatchObject({ session: { accessToken: APP_TOKEN } })
      h.clock.advance(14 * MIN)
      expect(yield* appGet(h, 40 * MIN)).toMatchObject({ session: { accessToken: APP_TOKEN } })
      h.clock.advance(MIN)
      h.appTokens!.onMint(minted(h.clock, 'app-token-2', { expiresIn: 30 * 60 }))
      expect(yield* appGet(h, 40 * MIN)).toMatchObject({ session: { accessToken: 'app-token-2' } })
      expect(h.appTokens!.calls).toHaveLength(2)
    }),
  )
})

const exchange = (_h: Harness, expires: number, refresh?: string) => ({
  shop: SHOP,
  session: strip({ shop: SHOP, accessToken: `x-access-${expires}`, expires, refreshToken: refresh }),
})

describe('fallback: review round 2', () => {
  it.effect('never lets a copy of an earlier app token replace the chain, even after an exchange', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN, { expiresIn: 3600 }))
      yield* appGet(h)
      h.clock.advance(55 * MIN)
      h.appTokens!.onMint(minted(h.clock, 'app-token-2', { expiresIn: 3600 }))
      expect(yield* appGet(h, 10 * MIN)).toMatchObject({ session: { accessToken: 'app-token-2' } })
      const old = { shop: SHOP, accessToken: APP_TOKEN, expires: h.clock.now() + 5 * MIN }
      expect(yield* h.core.putSession({ shop: SHOP, session: old })).toEqual({ status: 'merged' })
      expect(h.store.record?.needsReauth).toBeDefined()

      // The merchant opens the app; a job then writes back its old copy, which expires later than the new chain token.
      yield* h.core.putSession(exchange(h, h.clock.now() + 2 * MIN, 'x-refresh'))
      const late = { shop: SHOP, accessToken: 'app-token-2', expires: h.clock.now() + HOUR }
      expect(yield* h.core.putSession({ shop: SHOP, session: late })).toEqual({ status: 'merged' })
      expect(h.stored().refresh).toBe('x-refresh')
    }),
  )

  it.effect('re-asks the chain for a caller that joined a mint discarded by an exchange', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      const mint = h.appTokens!.deferMint()
      const first = yield* Effect.forkChild(appGet(h))
      yield* h.appTokens!.waitForCalls(1)
      // The second caller reads the shop while the mint is out, so it joins that mint.
      const read = recordReads(h, 1)
      const second = yield* Effect.forkChild(appGet(h))
      yield* read
      yield* h.core.putSession(exchange(h, h.clock.now() + HOUR, 'x-refresh'))
      yield* Deferred.succeed(mint, minted(h.clock, APP_TOKEN))
      for (const answer of [yield* Fiber.join(first), yield* Fiber.join(second)]) {
        expect(answer).toMatchObject({ status: 'ok', session: { accessToken: `x-access-${h.clock.now() + HOUR}` } })
      }
    }),
  )

  it.effect('mints again for the new chain when it still needs an app token', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      const first = h.appTokens!.deferMint()
      const pending = yield* Effect.forkChild(appGet(h))
      yield* h.appTokens!.waitForCalls(1)
      // A library exchange without a refresh token, with too little left to serve.
      yield* h.core.putSession(exchange(h, h.clock.now() + 2 * MIN))
      h.appTokens!.onMint(minted(h.clock, 'app-token-2'))
      yield* Deferred.succeed(first, minted(h.clock, APP_TOKEN))
      expect(yield* Fiber.join(pending)).toMatchObject({ source: 'app_token', session: { accessToken: 'app-token-2' } })
    }),
  )

  it.effect('neither reports nor holds a rejection that was discarded with its chain', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      const mint = h.appTokens!.deferMint()
      const pending = yield* Effect.forkChild(appGet(h))
      yield* h.appTokens!.waitForCalls(1)
      yield* h.core.putSession(exchange(h, h.clock.now() + HOUR, 'x-refresh'))
      yield* Deferred.succeed(mint, failure(h.clock, 'terminal'))
      expect(yield* Fiber.join(pending)).toMatchObject({
        status: 'ok',
        session: { accessToken: `x-access-${h.clock.now() + HOUR}` },
      })
      expect(h.reports.filter((r) => r.context.op === 'mint')).toEqual([])
      expect(h.store.record?.mintRejected).toBeUndefined()
      expect((yield* h.core.describe({ shop: SHOP })).mintRejected).toBeUndefined()
    }),
  )

  it.effect('serves a token that lives 6 minutes or less', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN, { expiresIn: 300 }))
      expect(yield* appGet(h)).toMatchObject({ session: { accessToken: APP_TOKEN } })
      h.clock.advance(2 * MIN)
      expect(yield* appGet(h)).toMatchObject({ session: { accessToken: APP_TOKEN } })
      expect(h.appTokens!.calls).toHaveLength(1)
    }),
  )
})

describe('getSession: wait budget', () => {
  it.effect('starts the wait at the first token call, not before a slow legacy import', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true, callerWaitMs: 100 })
      h.legacyKv!.setJson(`offline_${SHOP}`, [
        ['accessToken', 'old-access'],
        ['expires', h.clock.now() - MIN],
        ['refreshToken', 'old-refresh'],
      ])
      h.legacyKv!.holdGet = () =>
        new Promise((resolve) => {
          setTimeout(resolve, 150)
        })
      const refresh = h.tokens.deferRefresh()
      const pending = yield* Effect.forkChild(h.get())
      yield* h.tokens.waitForCalls(1)
      setTimeout(() => Deferred.doneUnsafe(refresh, Exit.succeed(success(h.clock, { access: 'access-2' }))), 50)
      expect(yield* Fiber.join(pending)).toMatchObject({ status: 'ok', session: { accessToken: 'access-2' } })
    }),
  )
})

describe('fallback: describe', () => {
  it.effect('shows the fallback kid and expiry, and its sealing key among the kids', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ appTokens: true })
      yield* quarantined(h)
      h.appTokens!.onMint(minted(h.clock, APP_TOKEN))
      yield* appGet(h)
      h.keyring.currentKid = 'kid-b'
      yield* h.core.reportUnauthorized({ shop: SHOP, tokenFp: yield* fp(APP_TOKEN) })
      h.clock.advance(MIN)
      h.appTokens!.onMint(minted(h.clock, 'app-token-2'))
      yield* appGet(h)
      const status = yield* h.core.describe({ shop: SHOP })
      expect(status.fallback).toEqual({ kid: 'sig-kid-1', expires: h.clock.now() + 3_599_000 })
      expect(status.kids).toEqual(['kid-a', 'kid-b'])
      expect(JSON.stringify(status)).not.toContain('app-token')
    }),
  )
})
