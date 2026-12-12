import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'

import { createKeyring } from '../../src/crypto.js'
import type { ShopSessionsDurableObject } from '../../src/durable-object.js'
import type { ShopRecord } from '../../src/types.js'
import { DAY, HOUR, MINUTE, clock, fake, fp, installShop, newShop, rpc, stubFor, useFreshFake } from './helpers.js'
import type { Stub } from './helpers.js'

useFreshFake()

/** What a call rejects with; the test fails if it resolves or rejects with a non-Error. */
const rejection = <P extends PromiseLike<unknown>>(call: () => P): Effect.Effect<Error> =>
  rpc(() =>
    Promise.resolve(call()).then(
      () => undefined,
      (error: unknown) => error,
    ),
  ).pipe(
    Effect.filterOrElse(
      (outcome): outcome is Error => outcome instanceof Error,
      () => Effect.die(new Error('expected the call to throw')),
    ),
  )

// RPC errors keep their own fields only from some compatibility date on; at wrangler.jsonc's (the oldest supported) only
// the message crosses (DESIGN.md §2).
const errorFieldsCrossRpc = env.TEST_COMPATIBILITY_DATE > '2024-09-23'

/** A configuration error by its code where it survives RPC, else by a short stable fragment of its message. */
function expectConfigurationError(error: Error, code: string, fragment: string, label: string): void {
  if (errorFieldsCrossRpc) {
    expect(error, label).toMatchObject({ name: 'ShopSessionError', context: { kind: 'configuration', code } })
  } else {
    expect(error.message, label).toContain(fragment)
  }
}

/** Every RPC method, as the rejection a broken or mismatched object answers it with. */
function everyRpc(stub: Stub, shop: string): Array<[string, Effect.Effect<Error>]> {
  return [
    ['getSession', rejection(() => stub.getSession({ shop, caller: 'library' }))],
    [
      'putSession',
      rejection(() => stub.putSession({ shop, session: { shop, accessToken: 'shpat_x', expires: Date.now() } })),
    ],
    ['reportUnauthorized', rejection(() => stub.reportUnauthorized({ shop, tokenFp: 'fp' }))],
    ['destroy', rejection(() => stub.destroy({ shop }))],
    ['importLegacy', rejection(() => stub.importLegacy({ shop }))],
    ['describe', rejection(() => stub.describe({ shop }))],
  ]
}

describe('configuration', () => {
  it.live('fails closed on every call with a malformed keyring, without echoing it', () =>
    Effect.gen(function* () {
      const shop = newShop('broken-keyring')
      const stub = stubFor(shop, env.BROKEN_KEYRING)
      for (const [name, rejected] of everyRpc(stub, shop)) {
        const error = yield* rejected
        expectConfigurationError(error, 'keyring', 'SHOPIFY_SESSION_ENCRYPTION_KEYS', name)
        expect(error.message, name).not.toContain('bm90IGEga2V5')
      }
      expect(
        yield* rpc(() => runInDurableObject(stub, (_: ShopSessionsDurableObject, state) => state.storage.list())),
      ).toEqual(new Map())
    }),
  )

  it.live('fails closed on every call without the API secret', () =>
    Effect.gen(function* () {
      const shop = newShop('no-credentials')
      const stub = stubFor(shop, env.NO_CREDENTIALS)
      for (const [name, rejected] of everyRpc(stub, shop)) {
        expectConfigurationError(yield* rejected, 'missing_api_secret', 'SHOPIFY_API_SECRET', name)
      }
    }),
  )

  it.live('fails closed on every call on a key-value-backed class', () =>
    Effect.gen(function* () {
      const shop = newShop('kv-backed')
      const stub = stubFor(shop, env.KV_BACKED)
      for (const [name, rejected] of everyRpc(stub, shop)) {
        expectConfigurationError(yield* rejected, 'kv_storage', 'new_sqlite_classes', name)
      }
      expect(
        yield* rpc(() => runInDurableObject(stub, (_: ShopSessionsDurableObject, state) => state.storage.list())),
      ).toEqual(new Map())
    }),
  )

  it.live('re-arms the alarm of a key-value-backed class instead of throwing', () =>
    Effect.gen(function* () {
      const shop = newShop('kv-backed-alarm')
      const stub = stubFor(shop, env.KV_BACKED)
      yield* rpc(() =>
        runInDurableObject(stub, async (_: ShopSessionsDurableObject, state) => {
          await state.storage.put('record', { v: 1, shop, pairObtainedAt: Date.now() })
          await state.storage.setAlarm(Date.now() + MINUTE)
        }),
      )
      expect(yield* rpc(() => runDurableObjectAlarm(stub))).toBe(true)
      const [alarm, errors] = yield* rpc(() =>
        runInDurableObject(stub, (_: ShopSessionsDurableObject, state) =>
          Promise.all([state.storage.getAlarm(), state.storage.get('alarm-error')]),
        ),
      )
      expect(alarm).toBeGreaterThan(Date.now() + MINUTE / 2)
      expect(errors).toMatchObject({ count: 1 })
      expect(fake.calls).toEqual([])
    }),
  )

  it.live('re-arms the alarm instead of throwing when the configuration is broken', () =>
    Effect.gen(function* () {
      const shop = newShop('broken-alarm')
      const stub = stubFor(shop, env.BROKEN_KEYRING)
      yield* rpc(() =>
        runInDurableObject(stub, async (_: ShopSessionsDurableObject, state) => {
          await state.storage.put('record', { v: 1, shop, pairObtainedAt: Date.now() })
          await state.storage.setAlarm(Date.now() + MINUTE)
        }),
      )

      expect(yield* rpc(() => runDurableObjectAlarm(stub))).toBe(true)

      const alarm = yield* rpc(() =>
        runInDurableObject(stub, (_: ShopSessionsDurableObject, state) => state.storage.getAlarm()),
      )
      expect(alarm).toBeGreaterThan(Date.now() + MINUTE / 2)
      expect(fake.calls).toEqual([])
    }),
  )

  it.live('keeps backing off across evictions while the configuration stays broken', () =>
    Effect.gen(function* () {
      const shop = newShop('broken-evicted')
      const stub = stubFor(shop, env.BROKEN_KEYRING)
      yield* rpc(() =>
        runInDurableObject(stub, async (_: ShopSessionsDurableObject, state) => {
          await state.storage.put('record', { v: 1, shop, pairObtainedAt: clock.now() })
          await state.storage.setAlarm(Date.now() + MINUTE)
        }),
      )
      const delays: Array<number> = []
      for (let run = 0; run < 3; run++) {
        // Idle objects are evicted between alarms; the backoff must not start over.
        yield* rpc(() => evictDurableObject(stub))
        expect(yield* rpc(() => runDurableObjectAlarm(stub))).toBe(true)
        const at = yield* rpc(() =>
          runInDurableObject(stub, (_: ShopSessionsDurableObject, state) => state.storage.getAlarm()),
        )
        delays.push(Math.round(((at ?? 0) - clock.now()) / MINUTE))
      }
      expect(delays).toEqual([1, 5, 30])
      const errors = yield* rpc(() =>
        runInDurableObject(stub, (_: ShopSessionsDurableObject, state) => state.storage.get('alarm-error')),
      )
      expect(errors).toMatchObject({ count: 3 })
    }),
  )
})

describe('encryption keys', () => {
  it.live('reads a record sealed under an earlier key, which the keyring holds for decryption only', () =>
    Effect.gen(function* () {
      const shop = newShop('older-key')
      const [current, older] = env.SHOPIFY_SESSION_ENCRYPTION_KEYS.split(',')
      const sealer = yield* rpc(() => createKeyring(`${older},${current}`))
      const now = clock.now()
      const record: ShopRecord = {
        v: 1,
        shop,
        token: yield* sealer.seal('shpat_older', `${shop}|token`),
        tokenFp: yield* fp('shpat_older'),
        expires: now + HOUR,
        refresh: yield* sealer.seal('shprt_older', `${shop}|refresh`),
        refreshFp: yield* fp('shprt_older'),
        refreshExpires: now + 90 * DAY,
        source: 'exchange',
        pairObtainedAt: now,
        chainOriginExpires: now + HOUR,
      }
      const stub = stubFor(shop)
      yield* rpc(() =>
        runInDurableObject(stub, (_: ShopSessionsDurableObject, state) => state.storage.put('record', record)),
      )
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'app' }))).toMatchObject({
        status: 'ok',
        session: { accessToken: 'shpat_older' },
      })
      expect(yield* rpc(() => stub.describe({ shop }))).toMatchObject({ state: 'ok', kids: [sealer.currentKid] })
    }),
  )

  it.live('describe reports the live keyring and credentials, which a rotation checks a deploy against', () =>
    Effect.gen(function* () {
      const live = yield* rpc(() => createKeyring(env.SHOPIFY_SESSION_ENCRYPTION_KEYS))
      const shop = newShop('live-config')
      const status = yield* rpc(() => stubFor(shop).describe({ shop }))
      expect(status.exists).toBe(false)
      expect(status.keyring).toEqual({ kids: [...live.kids] })
      expect(status.keyring.kids).toHaveLength(2)

      // The credential fingerprint is stable for the same credentials (another object, a new instance)...
      const { credFp } = status.credentials
      expect(credFp).not.toBe('')
      const other = newShop('live-config-other')
      expect((yield* rpc(() => stubFor(other).describe({ shop: other }))).credentials.credFp).toBe(credFp)
      yield* rpc(() => evictDurableObject(stubFor(shop)))
      expect((yield* rpc(() => stubFor(shop).describe({ shop }))).credentials.credFp).toBe(credFp)
      const sameSecret = newShop('live-config-fallback')
      expect(
        (yield* rpc(() => stubFor(sameSecret, env.APP_TOKENS).describe({ shop: sameSecret }))).credentials.credFp,
      ).toBe(credFp)
      // ...changes with the secret (primary mode runs without one)...
      const noSecret = newShop('live-config-primary')
      expect(
        (yield* rpc(() => stubFor(noSecret, env.APP_TOKEN_PRIMARY).describe({ shop: noSecret }))).credentials.credFp,
      ).not.toBe(credFp)
      // ...and never shows the secret.
      expect(credFp).not.toContain(env.SHOPIFY_API_SECRET)
    }),
  )
})

describe('shop checks', () => {
  it.live('rejects a shop that is not in canonical form', () =>
    Effect.gen(function* () {
      const shop = newShop('canonical')
      const stub = stubFor(shop)
      for (const input of [shop.toUpperCase(), ` ${shop}`, `${shop}/`, 'example.com']) {
        const error = yield* rejection(() => stub.getSession({ shop: input, caller: 'library' }))
        // A TypeError carries no code, at any compatibility date.
        expect(error).toBeInstanceOf(TypeError)
        expect(error.message).toContain('canonical')
      }
    }),
  )

  it.live('rejects a shop other than the one the object is named after', () =>
    Effect.gen(function* () {
      const shop = newShop('named')
      const other = newShop('other')
      const { stub } = yield* installShop(shop)

      for (const [name, rejected] of everyRpc(stub, other)) {
        const error = yield* rejected
        expect(error, name).toBeInstanceOf(TypeError)
        expect(error.message, name).toContain('does not match')
      }
      expect(yield* rpc(() => stub.describe({ shop }))).toMatchObject({ exists: true, shop })
    }),
  )

  it.live('rejects another shop even as the first call to a fresh object', () =>
    Effect.gen(function* () {
      const shop = newShop('fresh')
      const error = yield* rejection(() => stubFor(shop).describe({ shop: newShop('intruder') }))
      expect(error).toBeInstanceOf(TypeError)
      expect(error.message).toContain('does not match')
    }),
  )
})
