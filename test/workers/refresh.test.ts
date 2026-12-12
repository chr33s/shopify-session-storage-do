import { abortAllDurableObjects, evictDurableObject, runDurableObjectAlarm } from 'cloudflare:test'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'

import {
  HOUR,
  MINUTE,
  clock,
  exchangeSession,
  fake,
  inspect,
  installShop,
  marker,
  newShop,
  rpc,
  settle,
  stubFor,
  useFreshFake,
  waitFor,
} from './helpers.js'
import type { Stub } from './helpers.js'

useFreshFake()

const decodeOrder = Schema.decodeUnknownSync(Schema.Array(Schema.Literals(['first', 'second'])))

async function accessToken(stub: Stub, shop: string): Promise<string | undefined> {
  const result = await stub.getSession({ shop, caller: 'app' })
  return result.status === 'ok' ? result.session.accessToken : undefined
}

describe('refresh single flight', () => {
  it.live('makes one refresh for concurrent loads from separate stubs', () =>
    Effect.gen(function* () {
      const shop = newShop('concurrent')
      yield* installShop(shop, 2 * MINUTE)
      fake.delayMs = 150

      const results = yield* rpc(() =>
        Promise.all(Array.from({ length: 6 }, () => stubFor(shop).getSession({ shop, caller: 'library' }))),
      )

      expect(fake.callsFor(shop, 'refresh')).toHaveLength(1)
      const refreshed = fake.lastPair(shop)
      for (const result of results) {
        expect(result).toMatchObject({ status: 'ok', session: { shop, accessToken: refreshed.accessToken } })
      }
    }),
  )
})

describe('exchange races', () => {
  // Shopify processed exchange `first` and then `second`, which retired `first`'s refresh token. The library computed
  // `first`'s expiry later, so by expiry `first` looks newer and becomes current: only the alternate keeps the chain.
  for (const order of ['first, second', 'second, first'] as const) {
    it.live(`keeps the live chain when the exchanges arrive ${order}`, () =>
      Effect.gen(function* () {
        const shop = newShop('exchanges')
        const stub = stubFor(shop)
        const first = fake.exchange(shop)
        const second = fake.exchange(shop)
        expect(fake.isLive(first.refreshToken)).toBe(false)
        const sessions = {
          first: exchangeSession(shop, first, 2 * MINUTE + 10_000),
          second: exchangeSession(shop, second, 2 * MINUTE),
        }
        for (const name of decodeOrder(order.split(', '))) {
          expect((yield* rpc(() => stub.putSession({ shop, session: sessions[name] }))).status).toMatch(/stored|merged/)
        }
        expect(yield* rpc(() => stub.describe({ shop }))).toMatchObject({ source: 'exchange', alternates: 1 })

        // Two minutes left is under the hard floor: this load refreshes.
        const token = yield* rpc(() => accessToken(stub, shop))

        expect(fake.callsFor(shop, 'refresh').map((call) => [call.presented, call.status])).toEqual([
          [first.refreshToken, 401],
          [second.refreshToken, 200],
        ])
        const refreshed = fake.lastPair(shop)
        expect(token).toBe(refreshed.accessToken)
        const status = yield* rpc(() => stub.describe({ shop }))
        expect(status).toMatchObject({ state: 'ok', source: 'refresh' })
        expect(status.alternates ?? 0).toBe(0)
        expect(status.needsReauth).toBeUndefined()

        // The chain keeps rotating from the alternate's descendant.
        clock.advance(HOUR)
        const next = yield* rpc(() => accessToken(stub, shop))
        expect(fake.callsFor(shop, 'refresh').at(-1)).toMatchObject({ presented: refreshed.refreshToken, status: 200 })
        expect(next).toBe(fake.lastPair(shop).accessToken)
      }),
    )
  }
})

describe('instance loss during a refresh', () => {
  it.live('keeps the record consistent when the object is evicted during a background refresh', () =>
    Effect.gen(function* () {
      const shop = newShop('evicted')
      // Ten minutes left: served as is, refreshed in the background.
      const { stub, pair } = yield* installShop(shop, 10 * MINUTE)
      const hold = fake.hold(shop)

      expect(yield* rpc(() => accessToken(stub, shop))).toBe(pair.accessToken)
      yield* rpc(() => hold.waitReached())
      const issued = fake.lastPair(shop)
      expect(issued).not.toEqual(pair)

      // Eviction drains outstanding work (with a timeout), so let Shopify's answer arrive while it is under way.
      const eviction = evictDurableObject(stub)
      yield* rpc(
        () =>
          new Promise((resolve) => {
            setTimeout(resolve, 50)
          }),
      )
      hold.release()
      yield* rpc(() => eviction)

      // Whether the old instance stored the pair or not, the next one serves it without minting another.
      yield* waitFor(
        rpc(() => accessToken(stubFor(shop), shop)).pipe(Effect.map((token) => token === issued.accessToken)),
        'the issued pair',
      )
      expect(yield* rpc(() => stubFor(shop).describe({ shop }))).toMatchObject({ state: 'ok', source: 'refresh' })
      expect(fake.pairsFor(shop)).toEqual([pair, issued])
      for (const call of fake.callsFor(shop)) {
        expect(call).toMatchObject({ presented: pair.refreshToken, status: 200 })
      }
      expect(fake.isLive(issued.refreshToken)).toBe(true)
    }),
  )

  it.live('recovers after an abort while a caller waits on the refresh', () =>
    Effect.gen(function* () {
      const shop = newShop('aborted')
      const { stub, pair } = yield* installShop(shop, 2 * MINUTE)
      const hold = fake.hold(shop)

      // Handled from the start: the abort rejects it before the test gets back to it.
      const waiting = stub.getSession({ shop, caller: 'library' }).catch((error: unknown) => error)
      yield* rpc(() => hold.waitReached())
      const issued = fake.lastPair(shop)
      yield* rpc(() => abortAllDurableObjects())
      expect(yield* rpc(() => waiting)).toBeInstanceOf(Error)
      hold.release()

      expect(yield* rpc(() => accessToken(stubFor(shop), shop))).toBe(issued.accessToken)
      expect(fake.callsFor(shop, 'refresh').map((call) => call.presented)).toEqual([
        pair.refreshToken,
        pair.refreshToken,
      ])
      expect(fake.isLive(issued.refreshToken)).toBe(true)
    }),
  )
})

describe('a refresh lost to a deploy', () => {
  // The rotation's 10-minute settle (spec.secret-rotation.md, API-secret step 5) relies on this: the alarm, armed
  // before the call is sent, replays it with no caller.
  it.live('is replayed by the alarm within a minute of the lost call', () =>
    Effect.gen(function* () {
      const shop = newShop('deploy-lost')
      const { stub, pair } = yield* installShop(shop, 2 * MINUTE)
      const hold = fake.hold(shop)

      const waiting = stub.getSession({ shop, caller: 'library' }).catch((error: unknown) => error)
      yield* rpc(() => hold.waitReached())
      const sentAt = clock.now()
      // The deploy: the instance goes away with the call in flight, and Shopify's answer never reaches it.
      yield* rpc(() => abortAllDurableObjects())
      expect(yield* rpc(() => waiting)).toBeInstanceOf(Error)
      hold.release()

      const next = stubFor(shop)
      const pending = yield* rpc(() => next.describe({ shop }))
      expect(pending).toMatchObject({ attemptPending: true, nextAlarmAt: expect.any(Number) })
      expect(pending.nextAlarmAt!).toBeLessThanOrEqual(sentAt + MINUTE)

      expect(yield* rpc(() => runDurableObjectAlarm(next))).toBe(true)
      const replayed = fake.lastPair(shop)
      expect(fake.callsFor(shop, 'refresh').map((call) => call.presented)).toEqual([
        pair.refreshToken,
        pair.refreshToken,
      ])
      expect(yield* rpc(() => next.describe({ shop }))).toMatchObject({ state: 'ok', source: 'refresh' })
      expect((yield* rpc(() => next.describe({ shop }))).attemptPending).toBeUndefined()
      expect(yield* rpc(() => accessToken(next, shop))).toBe(replayed.accessToken)
    }),
  )
})

describe('destroy during a refresh', () => {
  it.live('does not resurrect the record when the refresh lands after the delete', () =>
    Effect.gen(function* () {
      const shop = newShop('destroyed')
      const { stub, pair } = yield* installShop(shop, 10 * MINUTE)
      const hold = fake.hold(shop)

      expect(yield* rpc(() => accessToken(stub, shop))).toBe(pair.accessToken)
      yield* rpc(() => hold.waitReached())
      expect(yield* rpc(() => stub.destroy({ shop }))).toEqual({ status: 'deleted' })
      hold.release()
      yield* settle(stub, shop)

      expect(yield* inspect(stub)).toEqual({ keys: [], alarm: null })
      expect(yield* rpc(() => stub.describe({ shop }))).toMatchObject({ exists: false, state: 'none' })
      expect(yield* marker(shop)).toMatchObject({ value: null })
      yield* waitFor(
        Effect.sync(() => fake.callsFor(shop).length === 1),
        'the refresh call',
      )
    }),
  )
})

describe('refusals at the token endpoint', () => {
  // DESIGN.md §2: bad client credentials answer 400 (a wrong secret `invalid_request`), so a 401 never means
  // configuration: it is the refresh token Shopify refused.
  it.live('treats a 400 for a wrong client secret as configuration and keeps the chain', () =>
    Effect.gen(function* () {
      const shop = newShop('wrong-secret')
      const { stub, pair } = yield* installShop(shop, 2 * MINUTE)
      fake.revokeSecret()

      yield* rpc(() => stub.getSession({ shop, caller: 'library' }))

      expect(fake.callsFor(shop, 'refresh').map((call) => [call.presented, call.status])).toEqual([
        [pair.refreshToken, 400],
      ])
      const status = yield* rpc(() => stub.describe({ shop }))
      expect(status).toMatchObject({ state: 'failing', failures: { kind: 'configuration', code: 'invalid_request' } })
      expect(status.needsReauth).toBeUndefined()
      // Shopify refused the credentials, not the refresh token.
      expect(fake.isLive(pair.refreshToken)).toBe(true)
    }),
  )

  it.live('treats a 401 for a retired refresh token as a dead chain, not configuration', () =>
    Effect.gen(function* () {
      const shop = newShop('retired-401')
      const { stub, pair } = yield* installShop(shop, 2 * MINUTE)
      // An exchange the object never saw retires its chain.
      fake.exchange(shop)

      expect(yield* rpc(() => stub.getSession({ shop, caller: 'library' }))).toMatchObject({
        status: 'needs_reauth',
        reason: 'refresh_rejected',
      })

      expect(fake.callsFor(shop, 'refresh').map((call) => [call.presented, call.status])).toEqual([
        [pair.refreshToken, 401],
      ])
      const status = yield* rpc(() => stub.describe({ shop }))
      expect(status.state).toBe('needs_reauth')
      expect(status.failures?.kind).not.toBe('configuration')
    }),
  )

  it.live('treats the older 401 invalid_request answer the same way', () =>
    Effect.gen(function* () {
      const shop = newShop('older-401')
      const { stub } = yield* installShop(shop, 2 * MINUTE)
      fake.script(shop, { status: 401, json: { error: 'invalid_request' } })

      yield* rpc(() => stub.getSession({ shop, caller: 'library' }))

      expect(fake.callsFor(shop, 'refresh').map((call) => call.status)).toEqual([401])
      const status = yield* rpc(() => stub.describe({ shop }))
      expect(status.state).toBe('needs_reauth')
      expect(status.failures?.kind).not.toBe('configuration')
    }),
  )
})
