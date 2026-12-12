// Application-only tokens as the primary offline session source (DESIGN.md §6.11).

import { env } from 'cloudflare:workers'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'

import { MINUTE, clock, exchangeSession, fake, newShop, rpc, stubFor, useFreshFake } from './helpers.js'
import type { Stub } from './helpers.js'

useFreshFake()

async function markInstalled(label: string): Promise<{ shop: string; stub: Stub }> {
  const shop = newShop(label)
  const stub = stubFor(shop, env.APP_TOKEN_PRIMARY)
  // The exchange registers the install with the fake (minting requires one); primary mode keeps only the marker.
  const result = await stub.putSession({ shop, session: exchangeSession(shop, fake.exchange(shop)) })
  expect(result.status).toBe('stored')
  expect(fake.callsFor(shop)).toEqual([])
  return { shop, stub }
}

describe('app-token primary mode', () => {
  it.live('mints for loadSession without a client secret and reuses the cache', () =>
    Effect.gen(function* () {
      const { shop, stub } = yield* rpc(() => markInstalled('primary-mint'))

      const first = yield* rpc(() => stub.getSession({ shop, caller: 'library' }))
      const [token] = fake.appTokensFor(shop)
      expect(first).toMatchObject({
        status: 'ok',
        source: 'app_token',
        session: { shop, accessToken: token },
      })
      expect(fake.callsFor(shop).map((call) => call.grant)).toEqual(['mint'])

      expect(yield* rpc(() => stub.getSession({ shop, caller: 'app' }))).toMatchObject({
        session: { accessToken: token },
      })
      expect(fake.callsFor(shop, 'mint')).toHaveLength(1)
      expect(yield* rpc(() => stub.describe({ shop }))).toMatchObject({
        source: 'app_token',
        signingKid: 'test-app-key-1',
        renewAfter: expect.any(Number),
      })
    }),
  )

  it.live('invalidateAndRefresh remints after a 401', () =>
    Effect.gen(function* () {
      const { shop, stub } = yield* rpc(() => markInstalled('primary-401'))
      yield* rpc(() => stub.getSession({ shop, caller: 'library' }))
      const [first] = fake.appTokensFor(shop)
      // Within the minute Shopify would hand back the same token; the 401 comes later in practice.
      clock.advance(MINUTE)

      const refreshed = yield* rpc(() => stub.invalidateAndRefresh({ shop, failedAccessToken: first }))
      expect(refreshed).toMatchObject({
        status: 'refreshed',
        session: { accessToken: fake.appTokensFor(shop)[1] },
      })
      expect(fake.callsFor(shop, 'mint')).toHaveLength(2)

      expect(yield* rpc(() => stub.invalidateAndRefresh({ shop, failedAccessToken: first }))).toEqual({
        status: 'ignored_stale',
      })
    }),
  )

  it.live('remints once the renew window opens', () =>
    Effect.gen(function* () {
      const { shop, stub } = yield* rpc(() => markInstalled('primary-renew'))
      yield* rpc(() => stub.getSession({ shop, caller: 'library' }))
      expect(fake.appTokensFor(shop)).toHaveLength(1)

      // Lifetime is ~1 h; renewAfter is 3–8 minutes before expiry, so 58 minutes is always past it.
      clock.advance(58 * MINUTE)
      const renewed = yield* rpc(() => stub.getSession({ shop, caller: 'library' }))
      expect(fake.appTokensFor(shop)).toHaveLength(2)
      expect(renewed).toMatchObject({
        source: 'app_token',
        session: { accessToken: fake.appTokensFor(shop)[1] },
      })
    }),
  )
})
