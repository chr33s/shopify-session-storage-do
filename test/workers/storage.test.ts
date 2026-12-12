// Storage compatibility and concurrency in real workerd: records written through the async storage API (as 0.2.x did)
// are served by the synchronous critical sections, and one object under concurrent RPCs stays consistent.

import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'

import { createKeyring } from '../../src/crypto.js'
import type { ShopSessionsDurableObject } from '../../src/durable-object.js'
import type { ShopRecord } from '../../src/types.js'
import {
  HOUR,
  MINUTE,
  clock,
  exchangeSession,
  fake,
  fp,
  installShop,
  newShop,
  rpc,
  settle,
  stubFor,
  useFreshFake,
} from './helpers.js'

useFreshFake()

describe('records written by 0.2.x', () => {
  it.live('serves, refreshes and describes a record put through the async storage API', () =>
    Effect.gen(function* () {
      const shop = newShop('compat')
      const stub = stubFor(shop)
      const pair = fake.exchange(shop)
      const keyring = yield* rpc(() => createKeyring(env.SHOPIFY_SESSION_ENCRYPTION_KEYS))
      const now = clock.now()
      // Exactly what 0.2.1 stored after an exchange: sealed fields as Uint8Array, AAD `${shop}|${field}`.
      const record: ShopRecord = {
        v: 1,
        shop,
        scope: pair.scope,
        token: yield* keyring.seal(pair.accessToken, `${shop}|token`),
        tokenFp: yield* fp(pair.accessToken),
        expires: now + 4 * MINUTE,
        refresh: yield* keyring.seal(pair.refreshToken, `${shop}|refresh`),
        refreshFp: yield* fp(pair.refreshToken),
        refreshExpires: now + 90 * 24 * HOUR,
        source: 'exchange',
        pairObtainedAt: now,
        chainOriginExpires: now + 4 * MINUTE,
      }
      yield* rpc(() =>
        runInDurableObject(stub, async (_instance: ShopSessionsDurableObject, state) => {
          await state.storage.put('record', record)
        }),
      )

      // Inside the library's window: the object refreshes before answering.
      const answer = yield* rpc(() => stub.getSession({ shop, caller: 'library' }))
      expect(answer.status).toBe('ok')
      const latest = fake.lastPair(shop)
      expect(latest.accessToken).not.toBe(pair.accessToken)
      expect(answer.status === 'ok' && answer.session.accessToken).toBe(latest.accessToken)

      // And what the new code wrote reads back through the async API, as an older build would read it.
      const stored = yield* rpc(() =>
        runInDurableObject(stub, (_instance: ShopSessionsDurableObject, state) =>
          state.storage.get<ShopRecord>('record'),
        ),
      )
      expect(stored?.source).toBe('refresh')
      expect(stored?.token?.iv).toBeInstanceOf(Uint8Array)
      expect(stored && (yield* keyring.open(stored.token!, `${shop}|token`))).toBe(latest.accessToken)
    }),
  )
})

describe('concurrent RPCs on one object', () => {
  it.live('stays consistent while a refresh, exchanges, reports and a destroy interleave', () =>
    Effect.gen(function* () {
      const shop = newShop('hammer')
      const { stub, pair } = yield* installShop(shop, 4 * MINUTE)
      const hold = fake.hold(shop)
      // The first load sends the refresh; everything else arrives while Shopify holds its answer.
      const calls: Array<Promise<unknown>> = [stub.getSession({ shop, caller: 'library' })]
      yield* rpc(() => hold.waitReached())
      for (let i = 0; i < 12; i++) {
        calls.push(
          stub.getSession({ shop, caller: 'library' }),
          stub.reportUnauthorized({ shop, tokenFp: `stale-${i}` }),
        )
        if (i % 4 === 0) {
          // Each exchange answered later than the one before, so the library dates each one later too.
          const session = exchangeSession(shop, fake.exchange(shop), HOUR + i * 1000)
          calls.push(stub.putSession({ shop, session }))
        }
        calls.push(stub.describe({ shop }))
      }
      hold.release()
      const settledAll = yield* rpc(() => Promise.allSettled(calls))
      expect(settledAll.filter((result) => result.status === 'rejected')).toEqual([])
      yield* settle(stub, shop)

      const status = yield* rpc(() => stub.describe({ shop }))
      expect(status.exists).toBe(true)
      // Whatever won, the stored chain is live at Shopify and the answer serves it.
      const answer = yield* rpc(() => stub.getSession({ shop, caller: 'library' }))
      expect(answer.status).toBe('ok')
      expect(answer.status === 'ok' && answer.session.accessToken).not.toBe(pair.accessToken)
      // Live means the next refresh succeeds.
      const before = fake.callsFor(shop, 'refresh').length
      clock.advance(HOUR)
      const next = yield* rpc(() => stub.getSession({ shop, caller: 'library' }))
      expect(
        fake
          .callsFor(shop, 'refresh')
          .slice(before)
          .map((call) => call.status),
      ).toEqual([200])
      expect(next).toMatchObject({ status: 'ok', session: { accessToken: fake.lastPair(shop).accessToken } })

      // A destroy racing more traffic leaves nothing behind.
      const racing = [
        stub.getSession({ shop, caller: 'library' }),
        stub.destroy({ shop }),
        stub.describe({ shop }),
        stub.putSession({ shop, session: exchangeSession(shop, fake.exchange(shop)) }),
      ]
      expect((yield* rpc(() => Promise.allSettled(racing))).filter((result) => result.status === 'rejected')).toEqual(
        [],
      )
      yield* settle(stub, shop)
      const after = yield* rpc(() => stub.describe({ shop }))
      // The put either landed after the destroy (a reinstall) or before it (deleted with it): never half of each.
      if (after.exists) {
        expect(after.state).toBe('ok')
      } else {
        expect(after.nextAlarmAt ?? null).toBeNull()
      }
    }),
  )
})
