import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'

import type { TokenCallResult } from '../../../src/types.js'
import { CRED_FP, DAY, HOUR, MIN, SHOP, failure, makeHarness, success, thrown } from './fakes.js'

const failing = (kind: 'transient' | 'configuration', retryAt: number) => ({
  count: 1,
  kind,
  code: kind === 'transient' ? 'http_503' : 'invalid_client',
  since: 0,
  retryAt,
  credFp: CRED_FP,
  reported: `${kind}:x`,
})

describe('rollover: expiring records', () => {
  it.effect('refreshes a pair obtained before the cut, and keeps the chain alive from it', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - HOUR })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))

      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({
        status: 'rolled',
        source: 'refresh',
      })
      expect(h.tokens.calls).toEqual([{ kind: 'refresh', shop: SHOP, token: 'refresh-1' }])
      expect(h.stored()).toMatchObject({ token: 'access-2', refresh: 'refresh-2' })
      expect(h.store.record).toMatchObject({ source: 'refresh', pairObtainedAt: h.clock.now() })
      expect(h.alarm.at).toBe(h.clock.now() + 30 * DAY)
    }),
  )

  it.effect('leaves a pair obtained at or after the cut alone', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() })
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({ status: 'current' })
      expect(h.tokens.calls).toEqual([])
    }),
  )

  it.effect('refreshes an imported pair whatever its import time says', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ source: 'import', pairObtainedAt: h.clock.now() })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() - MIN })).toMatchObject({
        status: 'rolled',
      })
    }),
  )

  it.effect('re-seals every field under the current key', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - HOUR, alternates: ['alt-1'] })
      h.keyring.currentKid = 'kid-b'
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })
      expect(yield* h.core.describe({ shop: SHOP })).toMatchObject({ kids: ['kid-b'] })
    }),
  )

  it.effect('ignores a backoff in progress: an operator asked', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - HOUR, failures: failing('transient', h.clock.now() + 6 * HOUR) })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toMatchObject({ status: 'rolled' })
      expect(h.store.record?.failures).toBeUndefined()
    }),
  )

  it.effect('answers a failure with its kind and code, backing off on the alarm schedule', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - HOUR })
      h.tokens.onRefresh(failure(h.clock, 'transient', { code: 'http_429', status: 429 }))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({
        status: 'failed',
        kind: 'transient',
        code: 'http_429',
        retryAt: h.clock.now() + MIN,
      })
      expect(h.alarm.at).toBe(h.clock.now() + MIN)
    }),
  )

  it.effect('answers a configuration failure as such', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - HOUR })
      h.tokens.onRefresh(failure(h.clock, 'configuration'))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toMatchObject({
        status: 'failed',
        kind: 'configuration',
        code: 'invalid_request',
      })
    }),
  )

  it.effect('quarantines a chain Shopify rejects, after trying its alternates', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - HOUR, alternates: ['alt-1'] })
      h.tokens.onRefresh(failure(h.clock, 'terminal'), failure(h.clock, 'terminal'))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({
        status: 'rejected',
        reason: 'refresh_rejected',
      })
      expect(h.tokens.calls.map((call) => call.token)).toEqual(['refresh-1', 'alt-1'])
      expect(h.store.record?.needsReauth).toMatchObject({ reason: 'refresh_rejected', credFp: CRED_FP })
    }),
  )

  it.effect('skips a pair without a refresh token', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ refresh: null, expires: h.clock.now() + HOUR, pairObtainedAt: h.clock.now() - HOUR })
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({
        status: 'skipped',
        reason: 'no_refresh_token',
      })
    }),
  )

  it.effect('joins a refresh in flight, and counts its pair as current', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - HOUR, expires: h.clock.now() + 2 * MIN })
      const held = h.tokens.deferRefresh()
      const load = yield* Effect.forkChild(h.get())
      yield* h.tokens.waitForCalls(1)
      const rolled = yield* Effect.forkChild(h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() }))
      yield* Deferred.succeed(held, success(h.clock, { access: 'access-2' }))
      yield* Fiber.join(load)
      expect(yield* Fiber.join(rolled)).toEqual({ status: 'current' })
      expect(h.tokens.calls).toHaveLength(1)
    }),
  )

  it.effect('looks again when an exchange replaces the record during its call', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - HOUR })
      const held = Deferred.makeUnsafe<TokenCallResult, Error>()
      h.tokens.onRefresh(held)
      const rolled = yield* Effect.forkChild(h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() }))
      yield* h.tokens.waitForCalls(1)
      const put = yield* h.core.putSession({
        shop: SHOP,
        session: {
          shop: SHOP,
          accessToken: 'access-x',
          // Later than the stored pair's expiry, so it becomes current.
          expires: h.clock.now() + 2 * HOUR,
          refreshToken: 'refresh-x',
          refreshTokenExpires: h.clock.now() + 90 * DAY,
        },
      })
      expect(put.status).toBe('stored')
      yield* Deferred.succeed(held, success(h.clock, { access: 'access-2' }))
      expect(yield* Fiber.join(rolled)).toEqual({ status: 'current' })
      expect(h.stored().token).toBe('access-x')
    }),
  )

  it.effect('needs a finite obtainedBefore and its own shop', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      expect(yield* thrown(h.core.rollover({ shop: SHOP, obtainedBefore: Number.NaN }))).toBeInstanceOf(TypeError)
      expect(yield* thrown(h.core.rollover({ shop: 'other.myshopify.com', obtainedBefore: 0 }))).toBeInstanceOf(
        TypeError,
      )
    }),
  )
})

describe('rollover: other records', () => {
  it.effect('answers none without a record', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({ status: 'none' })
    }),
  )

  it.effect('skips an unreadable record', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      yield* h.seed({ pairObtainedAt: h.clock.now() - HOUR })
      h.keyring.unknownKids.add('kid-a')
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({
        status: 'skipped',
        reason: 'unreadable',
      })
    }),
  )

  it.effect('migrates a legacy token at once with migration on, and lets its KV keys go', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true, migrateLegacy: true })
      yield* h.seedLegacy({ pairObtainedAt: h.clock.now() })
      h.legacyKv!.setJson(`offline_${SHOP}`, [['accessToken', 'legacy-1']])
      h.tokens.onMigrate(success(h.clock, { access: 'access-m' }))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({
        status: 'rolled',
        source: 'migrate',
      })
      expect(h.store.record?.source).toBe('migrate')
      expect([...h.legacyKv!.data.keys()]).toEqual([])
    }),
  )

  it.effect('leaves a legacy token alone with migration off', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: false })
      yield* h.seedLegacy()
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({
        status: 'skipped',
        reason: 'migration_off',
      })
    }),
  )

  it.effect('finishes a migration Shopify may have processed even with migration off', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ migrateLegacy: false })
      yield* h.seedLegacy({ attemptSince: h.clock.now() - MIN })
      h.tokens.onMigrate(success(h.clock, { access: 'access-m' }))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toMatchObject({ status: 'rolled' })
    }),
  )

  it.effect('does not retry a quarantine under the same credentials', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const since = h.clock.now() - DAY
      yield* h.seed({ needsReauth: { since, reason: 'refresh_rejected', credFp: CRED_FP } })
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toEqual({
        status: 'needs_reauth',
        since,
        reason: 'refresh_rejected',
      })
    }),
  )

  it.effect('retries a quarantine once the credentials changed', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ credFp: 'cred-fp-2' })
      yield* h.seed({ needsReauth: { since: h.clock.now() - DAY, reason: 'refresh_rejected', credFp: CRED_FP } })
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(yield* h.core.rollover({ shop: SHOP, obtainedBefore: h.clock.now() })).toMatchObject({ status: 'rolled' })
      expect(h.store.record?.needsReauth).toBeUndefined()
    }),
  )
})
