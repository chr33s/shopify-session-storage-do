import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { beforeEach } from '@effect/vitest'
import { Effect } from 'effect'
import { Digest } from 'effect/crypto'

import type { ShopSessionsDurableObject } from '../../src/durable-object.js'
import { fingerprint } from '../../src/fingerprint.js'
import type { SessionParams } from '../../src/types.js'
import type { Env } from './entry.js'
import { clock, fakeShopify } from './fake-shopify.js'
import type { Pair } from './fake-shopify.js'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

export const fake = fakeShopify()
export { clock }

/** Awaits a promise from the platform (an RPC stub, KV, the test pool); a rejection fails the test. */
export const rpc = <P extends PromiseLike<unknown>>(call: () => P): Effect.Effect<Awaited<P>> =>
  Effect.promise((): Promise<Awaited<P>> => Promise.resolve(call()))

/** Token fingerprint, as the object computes it. */
export const fp = (token: string): Effect.Effect<string> =>
  fingerprint(token).pipe(Effect.provide(Digest.layerWebCrypto))

/** Resets the fake Shopify and the clock before every test of the importing file. */
export function useFreshFake(): void {
  beforeEach(() => {
    fake.reset()
    clock.reset()
  })
}

let counter = 0

/** A shop no other test (or project run sharing storage) uses. */
export function newShop(label: string): string {
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('')
  return `${label}-${++counter}-${suffix}.myshopify.com`
}

type Namespace = Env['SHOP_SESSIONS']

export function stubFor(shop: string, namespace: Namespace = env.SHOP_SESSIONS) {
  return namespace.get(namespace.idFromName(shop))
}

export type Stub = ReturnType<typeof stubFor>

/** What `authenticate.admin` stores after a token exchange that returned `pair`. */
export function exchangeSession(shop: string, pair: Pair, expiresInMs = pair.expiresIn * 1000): SessionParams {
  const now = clock.now()
  return {
    shop,
    isOnline: false,
    scope: pair.scope,
    accessToken: pair.accessToken,
    expires: now + expiresInMs,
    refreshToken: pair.refreshToken,
    refreshTokenExpires: now + pair.refreshTokenExpiresIn * 1000,
  }
}

/** Exchanges a pair with the fake and stores it, as the library would. */
export const installShop = Effect.fnUntraced(function* (shop: string, expiresInMs?: number) {
  const stub = stubFor(shop)
  const pair = fake.exchange(shop)
  const result = yield* rpc(() => stub.putSession({ shop, session: exchangeSession(shop, pair, expiresInMs) }))
  if (result.status !== 'stored') {
    return yield* Effect.die(new Error(`putSession answered ${result.status}`))
  }
  return { stub, pair }
})

/** The object's raw storage and alarm. */
export const inspect = (stub: Stub): Effect.Effect<{ keys: Array<string>; alarm: number | null }> =>
  rpc(() =>
    runInDurableObject(stub, async (_instance: ShopSessionsDurableObject, state) => ({
      keys: [...(await state.storage.list()).keys()],
      alarm: await state.storage.getAlarm(),
    })),
  )

/** Polls `check` every 20 ms until it holds, failing the test after `timeoutMs`. */
export const waitFor = (check: Effect.Effect<boolean>, what: string, timeoutMs = 5000): Effect.Effect<void> =>
  Effect.suspend(() => {
    const deadline = Date.now() + timeoutMs
    const poll: Effect.Effect<void> = Effect.flatMap(check, (done) => {
      if (done) {
        return Effect.void
      }
      if (Date.now() > deadline) {
        return Effect.die(new Error(`timed out waiting for ${what}`))
      }
      return Effect.andThen(Effect.sleep(20), poll)
    })
    return poll
  })

/**
 * Waits until fake Shopify has answered every call for the shop and `describe` shows no token call pending, so the
 * object has applied (or, after a destroy, dropped) the outcome.
 */
export const settle = (stub: Stub, shop: string): Effect.Effect<void> =>
  Effect.andThen(
    waitFor(
      Effect.sync(() => fake.inFlight(shop) === 0),
      'Shopify to answer',
    ),
    waitFor(
      rpc(() => stub.describe({ shop })).pipe(Effect.map((status) => status.attemptPending !== true)),
      'the token call to be applied',
    ),
  )

/** A KVSessionStorage value (`Session.toPropertyArray(true)`) for an offline session. */
export function legacyValue(shop: string, fields: Record<string, string | number | boolean>): string {
  return JSON.stringify([
    ['id', `offline_${shop}`],
    ['shop', shop],
    ['state', ''],
    ['isOnline', false],
    ...Object.entries(fields),
  ])
}

export const putLegacy = Effect.fnUntraced(function* (shop: string, fields: Record<string, string | number | boolean>) {
  yield* rpc(() => env.LEGACY.put(`offline_${shop}`, legacyValue(shop, fields)))
  yield* rpc(() => env.LEGACY.put(`shop:${shop}`, JSON.stringify([`offline_${shop}`])))
})

export const legacyKeys = Effect.fnUntraced(function* (shop: string) {
  const keys: Array<string> = []
  for (const key of [`offline_${shop}`, `shop:${shop}`]) {
    if ((yield* rpc(() => env.LEGACY.get(key))) !== null) {
      keys.push(key)
    }
  }
  return keys
})

export const marker = (shop: string) =>
  rpc(() => env.REGISTRY.getWithMetadata<{ since: number }>(`shop-session:${shop}`))
