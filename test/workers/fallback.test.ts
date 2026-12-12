// The application-only token fallback (DESIGN.md §6.10) in workerd, against the fake's assertion grant.

import { env } from 'cloudflare:workers'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'

import { APP_TOKEN_LIFETIME_S } from './fake-shopify.js'
import { HOUR, MINUTE, clock, exchangeSession, fake, fp, newShop, rpc, stubFor, useFreshFake } from './helpers.js'
import type { Stub } from './helpers.js'

useFreshFake()

async function install(label: string): Promise<{ shop: string; stub: Stub }> {
  const shop = newShop(label)
  const stub = stubFor(shop, env.APP_TOKENS)
  const result = await stub.putSession({ shop, session: exchangeSession(shop, fake.exchange(shop)) })
  expect(result.status).toBe('stored')
  return { shop, stub }
}

describe('app token fallback', () => {
  it.live('keeps background work running after an emergency secret revocation', () =>
    Effect.gen(function* () {
      const { shop, stub } = yield* rpc(() => install('revoked'))
      fake.revokeSecret()
      clock.advance(2 * HOUR)

      const app = yield* rpc(() => stub.getSession({ shop, caller: 'app' }))
      const [appToken] = fake.appTokensFor(shop)
      expect(app).toMatchObject({
        status: 'ok',
        source: 'app_token',
        session: { shop, accessToken: appToken, expires: expect.any(Number) },
      })
      // Shopify refuses the refresh with the revoked secret (400 invalid_request); the chain keeps the failure.
      expect(fake.callsFor(shop).map((call) => [call.grant, call.status])).toEqual([
        ['refresh', 400],
        ['mint', 200],
      ])
      expect(yield* rpc(() => stub.describe({ shop }))).toMatchObject({
        state: 'failing',
        failures: { kind: 'configuration', code: 'invalid_request' },
      })
      // The library is never handed one, so its token exchange can heal the chain.
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'library' }))).toMatchObject({
        status: 'tokenless',
        reason: 'token_endpoint',
      })

      expect(yield* rpc(() => stub.getSession({ shop, caller: 'app' }))).toMatchObject({
        session: { accessToken: appToken },
      })
      expect(fake.callsFor(shop, 'mint')).toHaveLength(1)
      expect(yield* rpc(() => stub.describe({ shop }))).toMatchObject({ fallback: { kid: 'test-app-key-1' } })

      // The merchant opens the app: the exchange replaces the chain and drops the fallback.
      yield* rpc(() => stub.putSession({ shop, session: exchangeSession(shop, fake.exchange(shop)) }))
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'app' }))).toMatchObject({
        session: { accessToken: fake.lastPair(shop).accessToken },
      })
      expect(yield* rpc(() => stub.describe({ shop }))).not.toHaveProperty('fallback')
    }),
  )

  it.live('mints a new token when the stored one runs low', () =>
    Effect.gen(function* () {
      const { shop, stub } = yield* rpc(() => install('renew'))
      fake.revokeSecret()
      clock.advance(2 * HOUR)
      yield* rpc(() => stub.getSession({ shop, caller: 'app' }))
      clock.advance((APP_TOKEN_LIFETIME_S - 5 * 60) * 1000)
      const renewed = yield* rpc(() => stub.getSession({ shop, caller: 'app' }))
      expect(fake.appTokensFor(shop)).toHaveLength(2)
      expect(renewed).toMatchObject({ source: 'app_token', session: { accessToken: fake.appTokensFor(shop)[1] } })
    }),
  )

  it.live('drops a token reported unauthorized and mints again', () =>
    Effect.gen(function* () {
      const { shop, stub } = yield* rpc(() => install('unauthorized'))
      fake.revokeSecret()
      clock.advance(2 * HOUR)
      yield* rpc(() => stub.getSession({ shop, caller: 'app' }))
      const [first] = fake.appTokensFor(shop)
      const firstFp = yield* fp(first!)
      expect(yield* rpc(() => stub.reportUnauthorized({ shop, tokenFp: firstFp }))).toEqual({ status: 'marked' })
      // A new token may be refused the same way: minting waits a minute.
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'app' }))).toMatchObject({ status: 'tokenless' })
      clock.advance(MINUTE)
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'app' }))).toMatchObject({
        session: { accessToken: fake.appTokensFor(shop)[1] },
      })
    }),
  )

  it.live('stops minting for an uninstalled shop after one rejection', () =>
    Effect.gen(function* () {
      const { shop, stub } = yield* rpc(() => install('uninstalled'))
      fake.uninstall(shop)
      clock.advance(2 * HOUR)
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'app' }))).toMatchObject({
        status: 'needs_reauth',
        reason: 'refresh_rejected',
      })
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'app' }))).toMatchObject({ status: 'needs_reauth' })
      expect(fake.callsFor(shop, 'mint').map((call) => call.status)).toEqual([401])
    }),
  )

  it.live('is refused once the signing key is revoked', () =>
    Effect.gen(function* () {
      const { shop, stub } = yield* rpc(() => install('key-revoked'))
      fake.revokeSecret()
      fake.revokeKey('test-app-key-1')
      clock.advance(2 * HOUR)
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'app' }))).toMatchObject({ status: 'tokenless' })
      expect(fake.callsFor(shop, 'mint').map((call) => call.status)).toEqual([401])
    }),
  )
})
