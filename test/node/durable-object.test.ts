// The Durable Object shell under Node, with `cloudflare:workers` aliased to a stand-in (vitest.config.ts) and a fake
// ctx. The real runtime is covered by test/workers.

import { afterEach, beforeEach, describe, expect, it, vi } from '@effect/vitest'
import { Effect } from 'effect'

import { createShopSessionsDurableObject } from '../../src/durable-object.js'
import type { ShopSessionsDurableObjectOptions } from '../../src/durable-object.js'
import type { ShopRecord } from '../../src/schema.js'
import { ShopSessionError } from '../../src/types.js'
import type { AppTokenKey, ReportContext } from '../../src/types.js'
import { FakeKV } from './core/fakes.js'
import { untyped } from './support/untyped.js'

const SHOP = 'shell.myshopify.com'
const MINUTE = 60_000

type Env = {
  SHOPIFY_API_KEY?: string
  SHOPIFY_API_SECRET?: string
  SHOPIFY_SESSION_ENCRYPTION_KEYS?: string
  REGISTRY: FakeKV
  LEGACY?: FakeKV
}

function randomKey(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
}

const KEYS = randomKey()

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    SHOPIFY_API_KEY: 'api-key',
    SHOPIFY_API_SECRET: 'api-secret',
    SHOPIFY_SESSION_ENCRYPTION_KEYS: KEYS,
    REGISTRY: new FakeKV(),
    ...overrides,
  }
}

function fakeCtx(name: string | undefined = SHOP) {
  const data = new Map<string, unknown>()
  let alarm: number | null = null
  const order: Array<string> = []
  const storage = {
    get: vi.fn(async (key: string) => structuredClone(data.get(key))),
    put: vi.fn(async (key: string, value: unknown) => {
      data.set(key, structuredClone(value))
    }),
    delete: vi.fn(async (key: string) => data.delete(key)),
    // The synchronous API of a SQLite-backed object, over the same data.
    kv: {
      get: vi.fn((key: string) => structuredClone(data.get(key))),
      put: vi.fn((key: string, value: unknown) => {
        data.set(key, structuredClone(value))
      }),
      delete: vi.fn((key: string) => data.delete(key)),
    },
    transactionSync: vi.fn(<T>(closure: () => T): T => closure()),
    deleteAll: vi.fn(async () => {
      order.push('deleteAll')
      data.clear()
    }),
    getAlarm: vi.fn(async () => alarm),
    setAlarm: vi.fn(async (at: number) => {
      alarm = at
    }),
    deleteAlarm: vi.fn(async () => {
      order.push('deleteAlarm')
      alarm = null
    }),
  }
  const waitUntil = vi.fn()
  const ctx = { id: { name, toString: () => 'id', equals: () => false }, storage, waitUntil }
  return { ctx: untyped<DurableObjectState>(ctx), data, storage, order, waitUntil, alarm: () => alarm }
}

const NOW = Date.UTC(2026, 9, 1)

function tokenResponse(n: number): Response {
  return Response.json({
    access_token: `shpat_new_${n}`,
    refresh_token: `shprt_new_${n}`,
    expires_in: 3600,
    refresh_token_expires_in: 7_776_000,
    scope: 'read_products',
  })
}

function setup(options: Partial<ShopSessionsDurableObjectOptions<Env>> = {}, env = makeEnv(), name?: string | null) {
  const report = vi.fn<(error: ShopSessionError, context: ReportContext) => void>()
  let calls = 0
  const fetch = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(tokenResponse(++calls)))
  const Class = createShopSessionsDurableObject<Env>({
    registry: (e) => ({ kv: e.REGISTRY }),
    report,
    fetch,
    now: () => NOW,
    ...options,
  })
  const fake = fakeCtx(name === null ? undefined : (name ?? SHOP))
  const object = new Class(fake.ctx, env)
  return { object, env, report, fetch, ...fake }
}

function exchange(expires = NOW + 3_600_000) {
  return {
    shop: SHOP,
    session: {
      shop: SHOP,
      accessToken: 'shpat_exchanged',
      refreshToken: 'shprt_exchanged',
      expires,
      refreshTokenExpires: NOW + 90 * 86_400_000,
      scope: 'read_products',
    },
  }
}

/** What workerd's synchronous KV methods do on a key-value-backed object. */
function unavailable(): never {
  throw new Error('The storage.kv (synchronous KV) API is only available for SQLite-backed Durable Objects')
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createShopSessionsDurableObject', () => {
  it('requires a registry', () => {
    expect(() => createShopSessionsDurableObject(untyped<ShopSessionsDurableObjectOptions<Env>>({}))).toThrow(
      /options\.registry\(env\) is required/,
    )
  })

  it('does no I/O in the constructor', () => {
    const { storage, waitUntil } = setup()
    const { kv, ...rest } = storage
    for (const fn of [...Object.values(rest), ...Object.values(kv)]) {
      expect(fn).not.toHaveBeenCalled()
    }
    expect(waitUntil).not.toHaveBeenCalled()
  })

  it.effect('serves the shop it is named after through one core', () =>
    Effect.gen(function* () {
      const { object, fetch } = setup()
      expect(yield* Effect.promise(() => object.putSession(exchange(NOW + 2 * MINUTE)))).toEqual({ status: 'stored' })
      // Two concurrent loads share the core's single flight: one refresh.
      const [a, b] = yield* Effect.promise(() =>
        Promise.all([
          object.getSession({ shop: SHOP, caller: 'library' }),
          object.getSession({ shop: SHOP, caller: 'library' }),
        ]),
      )
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(a).toMatchObject({ status: 'ok', session: { accessToken: 'shpat_new_1' } })
      expect(b).toEqual(a)
      expect(yield* Effect.promise(() => object.describe({ shop: SHOP }))).toMatchObject({
        exists: true,
        source: 'refresh',
      })
    }),
  )
})

describe('shop checks', () => {
  it.effect.each([
    ['uppercase', SHOP.toUpperCase()],
    ['padded', ` ${SHOP}`],
    ['trailing slash', `${SHOP}/`],
    ['not a shop', 'example.com'],
    ['not a string', 42],
  ])('rejects a %s shop', ([_label, shop]) =>
    Effect.gen(function* () {
      const { object } = setup()
      yield* Effect.promise(() =>
        expect(object.describe({ shop: untyped<string>(shop) })).rejects.toThrow(/canonical shop domain/),
      )
    }),
  )

  it.effect('rejects a missing input', () =>
    Effect.gen(function* () {
      const { object } = setup()
      yield* Effect.promise(() =>
        expect(object.describe(untyped<{ shop: string }>(undefined))).rejects.toThrow(/canonical shop domain/),
      )
    }),
  )

  it.effect('rejects a shop other than ctx.id.name', () =>
    Effect.gen(function* () {
      const { object, storage } = setup()
      yield* Effect.promise(() =>
        expect(object.describe({ shop: 'other.myshopify.com' })).rejects.toThrow(/does not match this object/),
      )
      expect(storage.get).not.toHaveBeenCalled()
      expect(storage.kv.get).not.toHaveBeenCalled()
    }),
  )

  it.effect('binds to the first shop when the runtime gives no name', () =>
    Effect.gen(function* () {
      const { object } = setup({}, makeEnv(), null)
      expect(yield* Effect.promise(() => object.describe({ shop: SHOP }))).toMatchObject({ exists: false })
      yield* Effect.promise(() =>
        expect(object.describe({ shop: 'other.myshopify.com' })).rejects.toThrow(/does not match this object/),
      )
    }),
  )

  it.effect('refuses a stored record that belongs to another shop', () =>
    Effect.gen(function* () {
      const { object, data, report } = setup()
      data.set('record', { v: 1, shop: 'other.myshopify.com', pairObtainedAt: NOW } satisfies ShopRecord)
      yield* Effect.promise(() => expect(object.describe({ shop: SHOP })).rejects.toThrow(/belongs to another shop/))
      expect(report.mock.calls[0]?.[1]).toMatchObject({ op: 'config', code: 'shop_mismatch' })
    }),
  )

  it.effect('accepts myshopify.io shops only when allowed', () =>
    Effect.gen(function* () {
      const io = 'dev.myshopify.io'
      yield* Effect.promise(() =>
        expect(setup({}, makeEnv(), io).object.describe({ shop: io })).rejects.toThrow(/canonical/),
      )
      expect(
        yield* Effect.promise(() => setup({ allowMyshopifyIo: true }, makeEnv(), io).object.describe({ shop: io })),
      ).toMatchObject({
        shop: io,
        exists: false,
      })
    }),
  )
})

/** Every RPC, once each. */
const calls = (object: ReturnType<typeof setup>['object']) => [
  () => object.getSession({ shop: SHOP, caller: 'library' }),
  () => object.putSession(exchange()),
  () => object.reportUnauthorized({ shop: SHOP, tokenFp: 'fp' }),
  () => object.destroy({ shop: SHOP }),
  () => object.importLegacy({ shop: SHOP }),
  () => object.describe({ shop: SHOP }),
]

describe('configuration', () => {
  it.effect.each([
    ['SHOPIFY_API_KEY', { SHOPIFY_API_KEY: undefined }, /SHOPIFY_API_KEY\) is missing or empty/, 'missing_api_key'],
    [
      'SHOPIFY_API_SECRET',
      { SHOPIFY_API_SECRET: '  ' },
      /SHOPIFY_API_SECRET\) is missing or empty/,
      'missing_api_secret',
    ],
    [
      'SHOPIFY_SESSION_ENCRYPTION_KEYS',
      { SHOPIFY_SESSION_ENCRYPTION_KEYS: undefined },
      /SHOPIFY_SESSION_ENCRYPTION_KEYS is not set/,
      'keyring',
    ],
  ] as const)('fails closed on every call without %s and reports it once', ([_name, overrides, message, code]) =>
    Effect.gen(function* () {
      const { object, report, data, env } = setup({}, makeEnv(overrides))
      for (const call of calls(object)) {
        yield* Effect.promise(() => expect(call()).rejects.toThrow(message))
      }
      expect(report).toHaveBeenCalledTimes(1)
      const [error, context] = report.mock.calls[0] ?? []
      expect(error).toBeInstanceOf(ShopSessionError)
      expect(context).toEqual({ shop: SHOP, op: 'config', kind: 'configuration', code })
      // Nothing was stored: no record, no registry marker.
      expect(data.size).toBe(0)
      expect(env.REGISTRY.data.size).toBe(0)
    }),
  )

  it.effect('never echoes a malformed key', () =>
    Effect.gen(function* () {
      const short = btoa('sixteen byte key')
      const { object } = setup({}, makeEnv({ SHOPIFY_SESSION_ENCRYPTION_KEYS: `${KEYS},${short}` }))
      const error = yield* Effect.promise(() =>
        object.describe({ shop: SHOP }).then(
          () => undefined,
          (error_: unknown) => error_,
        ),
      )
      expect(error).toBeInstanceOf(ShopSessionError)
      const { message } = untyped<ShopSessionError>(error)
      expect(message).toMatch(/entry 2 is 16 bytes, not 32/)
      expect(message).not.toContain(short)
      expect(message).not.toContain(KEYS)
    }),
  )

  it.effect('fails closed when the registry has no KV namespace', () =>
    Effect.gen(function* () {
      const { object } = setup({ registry: () => ({ kv: untyped<FakeKV>(undefined) }) })
      yield* Effect.promise(() =>
        expect(object.describe({ shop: SHOP })).rejects.toThrow(/registry\(env\) returned no KV namespace/),
      )
    }),
  )

  it.effect('fails closed on an object without SQLite storage, every call', () =>
    Effect.gen(function* () {
      const { object, storage, report } = setup()
      // A key-value-backed object has neither the synchronous KV API nor transactionSync.
      Reflect.deleteProperty(storage, 'kv')
      Reflect.deleteProperty(storage, 'transactionSync')
      for (let i = 0; i < 2; i++) {
        yield* Effect.promise(() => expect(object.describe({ shop: SHOP })).rejects.toThrow(/must be SQLite-backed/))
      }
      expect(report.mock.calls.map(([error]) => error.context.code)).toEqual(['kv_storage'])
    }),
  )

  it.effect('fails closed when the synchronous KV API throws, as workerd does on a key-value-backed object', () =>
    Effect.gen(function* () {
      const { object, storage, report } = setup()
      // workerd still hands out `storage.kv` there (and transactionSync); its methods throw.
      Object.assign(storage.kv, { get: unavailable, put: unavailable, delete: unavailable })
      yield* Effect.promise(() => expect(object.describe({ shop: SHOP })).rejects.toThrow(/must be SQLite-backed/))
      expect(report.mock.calls.map(([error]) => error.context.code)).toEqual(['kv_storage'])
    }),
  )

  it.effect('reads credentials and keys through the option functions when given', () =>
    Effect.gen(function* () {
      const env = makeEnv({ SHOPIFY_API_KEY: undefined, SHOPIFY_API_SECRET: undefined })
      const { object, fetch } = setup(
        { apiKey: () => 'custom-key', apiSecretKey: () => 'custom-secret', encryptionKeys: () => KEYS },
        { ...env, SHOPIFY_SESSION_ENCRYPTION_KEYS: 'not a keyring' },
      )
      yield* Effect.promise(() => object.putSession(exchange(NOW + 2 * MINUTE)))
      yield* Effect.promise(() => object.getSession({ shop: SHOP, caller: 'library' }))
      const body: unknown = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))
      expect(body).toMatchObject({ client_id: 'custom-key', client_secret: 'custom-secret' })
    }),
  )
})

const es256Pem = (): Effect.Effect<string> =>
  Effect.promise(async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
    return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8))}\n-----END PRIVATE KEY-----`
  })

describe('app token fallback', () => {
  it.effect(
    'turns the fallback off on a malformed key, reporting it once without echoing it, and keeps the chain',
    () =>
      Effect.gen(function* () {
        const privateKey = '-----BEGIN PRIVATE KEY-----\nbm90IGEga2V5\n-----END PRIVATE KEY-----'
        const { object, report, fetch } = setup({ appTokenKey: () => ({ kid: 'k1', alg: 'ES256', privateKey }) })
        expect(yield* Effect.promise(() => object.putSession(exchange()))).toEqual({ status: 'stored' })
        expect(yield* Effect.promise(() => object.getSession({ shop: SHOP, caller: 'app' }))).toMatchObject({
          status: 'ok',
        })
        yield* Effect.promise(() => object.describe({ shop: SHOP }))
        expect(report).toHaveBeenCalledTimes(1)
        const [error, context] = report.mock.calls[0] ?? []
        expect(error).toBeInstanceOf(ShopSessionError)
        expect(error?.message).toMatch(/not a valid ES256 private key.*fallback is off/)
        expect(error?.message).not.toContain('bm90IGEga2V5')
        expect(context).toEqual({ shop: SHOP, op: 'config', kind: 'configuration', code: 'app_token_key' })
        expect(fetch).not.toHaveBeenCalled()
      }),
  )

  it.effect('turns the fallback off when appTokenKey(env) throws, naming only the error type', () =>
    Effect.gen(function* () {
      const later = NOW + 10 * 3_600_000
      const { object, report } = setup({
        now: () => later,
        appTokenKey: (env) => untyped<AppTokenKey>(JSON.parse(String(env.SHOPIFY_API_SECRET))),
      })
      expect(yield* Effect.promise(() => object.putSession(exchange(later + 3_600_000)))).toEqual({ status: 'stored' })
      expect(report.mock.calls[0]?.[0]?.message).toMatch(
        /appTokenKey\(env\) threw SyntaxError; the app-token fallback is off/,
      )
      expect(report.mock.calls[0]?.[0]?.message).not.toContain('api-secret')
    }),
  )

  it.effect('reports a broken key at most hourly per isolate, across objects', () =>
    Effect.gen(function* () {
      const later = NOW + 20 * 3_600_000
      const privateKey = '-----BEGIN PRIVATE KEY-----\nbm90IGEga2V5\n-----END PRIVATE KEY-----'
      const options = { now: () => later, appTokenKey: () => ({ kid: 'k1', alg: 'ES256' as const, privateKey }) }
      const first = setup(options)
      const second = setup(options, makeEnv(), 'other.myshopify.com')
      yield* Effect.promise(() => first.object.describe({ shop: SHOP }))
      yield* Effect.promise(() => second.object.describe({ shop: 'other.myshopify.com' }))
      expect(first.report).toHaveBeenCalledTimes(1)
      expect(second.report).not.toHaveBeenCalled()
    }),
  )

  it.effect('is off when appTokenKey returns undefined', () =>
    Effect.gen(function* () {
      const { object, fetch } = setup({ appTokenKey: () => undefined })
      const expired = exchange(NOW - MINUTE)
      yield* Effect.promise(() =>
        object.putSession({ ...expired, session: { ...expired.session, refreshToken: undefined } }),
      )
      expect(yield* Effect.promise(() => object.getSession({ shop: SHOP, caller: 'app' }))).toMatchObject({
        status: 'needs_reauth',
      })
      expect(fetch).not.toHaveBeenCalled()
    }),
  )

  it.effect('mints through the shop token endpoint for an app caller once the chain is rejected', () =>
    Effect.gen(function* () {
      const privateKey = yield* es256Pem()
      const fetch = vi.fn(async (_url: string, init: RequestInit) =>
        String(init.body).startsWith('grant_type=client_credentials')
          ? Response.json({ access_token: 'shpat_app', expires_in: 3599, scope: 'read_products' })
          : Response.json({ error: 'invalid_request' }, { status: 401 }),
      )
      const { object } = setup({
        appTokenKey: () => ({ kid: 'k1', alg: 'ES256', privateKey }),
        fetch: untyped<typeof globalThis.fetch>(fetch),
      })
      yield* Effect.promise(() => object.putSession(exchange(NOW - MINUTE)))
      expect(yield* Effect.promise(() => object.getSession({ shop: SHOP, caller: 'library' }))).toMatchObject({
        status: 'needs_reauth',
      })
      expect(yield* Effect.promise(() => object.getSession({ shop: SHOP, caller: 'app' }))).toMatchObject({
        status: 'ok',
        source: 'app_token',
        session: { accessToken: 'shpat_app', expires: NOW + 3_599_000 },
      })
      const [url, init] =
        fetch.mock.calls.find(([, call]) => String(call.body).startsWith('grant_type=client_credentials')) ?? []
      expect(url).toBe(`https://${SHOP}/admin/oauth/access_token`)
      expect(String(init?.body)).not.toContain('api-secret')
      expect(yield* Effect.promise(() => object.describe({ shop: SHOP }))).toMatchObject({
        fallback: { kid: 'k1', expires: NOW + 3_599_000 },
      })
    }),
  )
})

describe('storage bindings', () => {
  it.effect('deletes all storage and then the alarm on destroy', () =>
    Effect.gen(function* () {
      const { object, order, data, alarm } = setup()
      yield* Effect.promise(() => object.putSession(exchange()))
      expect(alarm()).not.toBeNull()
      expect(yield* Effect.promise(() => object.destroy({ shop: SHOP }))).toEqual({ status: 'deleted' })
      // DESIGN §6.7 step 3: `deleteAll()`, then `deleteAlarm()` explicitly (old compat dates keep the alarm on
      // deleteAll, §2).
      expect(order.slice(0, 2)).toEqual(['deleteAll', 'deleteAlarm'])
      expect(data.size).toBe(0)
      expect(alarm()).toBeNull()
    }),
  )

  it.effect('rejects an RPC input that does not match its schema, storing nothing', () =>
    Effect.gen(function* () {
      const { object, data } = setup()
      const input = exchange()
      const bad = { ...input, session: { ...input.session, scope: untyped<string>(null) } }
      yield* Effect.promise(() => expect(object.putSession(bad)).rejects.toThrow(/invalid putSession input/))
      expect(data.size).toBe(0)
    }),
  )

  it.effect('still destroys a record that does not match its schema', () =>
    Effect.gen(function* () {
      const { object, data, env } = setup()
      yield* Effect.promise(() => object.putSession(exchange()))
      data.set('record', { ...untyped<ShopRecord>(data.get('record')), expires: 'soon' })
      yield* Effect.promise(() => expect(object.describe({ shop: SHOP })).rejects.toThrow(/does not match its schema/))
      expect(yield* Effect.promise(() => object.destroy({ shop: SHOP, uninstalledAt: NOW }))).toEqual({
        status: 'deleted',
      })
      expect(data.size).toBe(0)
      expect(env.REGISTRY.data.has(`shop-session:${SHOP}`)).toBe(false)
    }),
  )

  it.effect('stores the record under one key and writes the registry marker', () =>
    Effect.gen(function* () {
      const { object, data, env } = setup()
      yield* Effect.promise(() => object.putSession(exchange()))
      expect([...data.keys()]).toEqual(['record'])
      expect(env.REGISTRY.data.get(`shop-session:${SHOP}`)).toEqual({ value: '', metadata: { since: NOW } })
    }),
  )

  it.effect('uses a custom registry prefix', () =>
    Effect.gen(function* () {
      const { object, env } = setup({ registry: (e) => ({ kv: e.REGISTRY, prefix: 'shops/' }) })
      yield* Effect.promise(() => object.putSession(exchange()))
      expect([...env.REGISTRY.data.keys()]).toEqual([`shops/${SHOP}`])
    }),
  )

  it.effect('runs background refreshes under ctx.waitUntil', () =>
    Effect.gen(function* () {
      const { object, waitUntil } = setup()
      yield* Effect.promise(() => object.putSession(exchange(NOW + 10 * MINUTE)))
      expect(yield* Effect.promise(() => object.getSession({ shop: SHOP, caller: 'library' }))).toMatchObject({
        session: { accessToken: 'shpat_exchanged' },
      })
      expect(waitUntil).toHaveBeenCalled()
      yield* Effect.promise(() => Promise.all(waitUntil.mock.calls.map(([work]: Array<unknown>) => work)))
      // Once the work handed to waitUntil settles, the refreshed pair is what the object serves.
      expect(yield* Effect.promise(() => object.getSession({ shop: SHOP, caller: 'library' }))).toMatchObject({
        session: { accessToken: 'shpat_new_1' },
      })
      expect(yield* Effect.promise(() => object.describe({ shop: SHOP }))).toMatchObject({ source: 'refresh' })
    }),
  )

  it.effect('reads legacyKv on every use', () =>
    Effect.gen(function* () {
      const legacy = new FakeKV()
      const legacyKv = vi.fn((_env: Env) => legacy as FakeKV | undefined)
      const { object } = setup({ legacyKv })
      expect(yield* Effect.promise(() => object.getSession({ shop: SHOP, caller: 'library' }))).toEqual({
        status: 'none',
      })
      expect(legacy.ops.some((op) => op.op === 'get')).toBe(true)

      // The namespace is gone from the next use on: the object no longer reads the old one.
      legacyKv.mockReturnValue(undefined)
      legacy.ops.length = 0
      expect(yield* Effect.promise(() => object.getSession({ shop: SHOP, caller: 'library' }))).toEqual({
        status: 'none',
      })
      expect(legacy.ops).toEqual([])
    }),
  )
})

describe('alarm', () => {
  it.effect('does nothing without a record', () =>
    Effect.gen(function* () {
      const { object, data, alarm, report } = setup({}, makeEnv({ SHOPIFY_API_KEY: undefined }))
      yield* Effect.promise(() => object.alarm())
      expect(alarm()).toBeNull()
      expect(data.size).toBe(0)
      expect(report).not.toHaveBeenCalled()
    }),
  )

  it.effect('re-arms instead of throwing when the configuration is broken, reporting at most hourly', () =>
    Effect.gen(function* () {
      let now = NOW
      const env = makeEnv({ SHOPIFY_SESSION_ENCRYPTION_KEYS: '' })
      const { object, data, alarm, report } = setup({ now: () => now }, env)
      data.set('record', { v: 1, shop: SHOP, pairObtainedAt: NOW } satisfies ShopRecord)

      yield* Effect.promise(() => object.alarm())
      expect(alarm()).toBe(NOW + MINUTE)
      now += 30 * MINUTE
      yield* Effect.promise(() => object.alarm())
      expect(alarm()).toBe(now + 5 * MINUTE)
      expect(report).toHaveBeenCalledTimes(1)
      expect(report.mock.calls[0]?.[1]).toMatchObject({ op: 'config', code: 'keyring' })

      now += 31 * MINUTE
      yield* Effect.promise(() => object.alarm())
      expect(report).toHaveBeenCalledTimes(2)
      expect(report.mock.calls[1]?.[1]).toMatchObject({ op: 'config', code: 'keyring' })
    }),
  )

  it.effect(
    'keeps the configuration-error backoff and report throttle across instances, and clears them on success',
    () =>
      Effect.gen(function* () {
        let now = NOW
        const env = makeEnv({ SHOPIFY_SESSION_ENCRYPTION_KEYS: '' })
        const report = vi.fn<(error: ShopSessionError, context: ReportContext) => void>()
        const Class = createShopSessionsDurableObject<Env>({
          registry: (e) => ({ kv: e.REGISTRY }),
          report,
          now: () => now,
        })
        const fake = fakeCtx()
        fake.data.set('record', { v: 1, shop: SHOP, pairObtainedAt: NOW } satisfies ShopRecord)
        const delays: Array<number> = []
        for (const gap of [0, 1, 5, 30, 120, 360]) {
          now += gap * MINUTE
          // A fresh instance every time, as after an eviction between alarms; storage survives.
          yield* Effect.promise(() => new Class(fake.ctx, env).alarm())
          delays.push((fake.alarm() ?? 0) - now)
        }
        expect(delays).toEqual([1, 5, 30, 120, 360, 360].map((minutes) => minutes * MINUTE))
        // At the first failure, then at the first failure an hour or more after the last report.
        expect(report.mock.calls.map(([, context]) => context.code)).toEqual(['keyring', 'keyring', 'keyring'])

        // Fixed within the hour of the last report.
        now += 10 * MINUTE
        yield* Effect.promise(() => new Class(fake.ctx, makeEnv()).alarm())
        expect(report).toHaveBeenCalledTimes(3)

        // The success cleared the count and the throttle: the next failure starts over at the first delay, and is
        // reported even though the last report is under an hour old.
        now += 10 * MINUTE
        yield* Effect.promise(() => new Class(fake.ctx, env).alarm())
        expect((fake.alarm() ?? 0) - now).toBe(MINUTE)
        expect(report).toHaveBeenCalledTimes(4)
      }),
  )

  it.effect('reports a configuration error once when an RPC and an alarm hit one instance seconds apart', () =>
    Effect.gen(function* () {
      let now = NOW
      for (const order of [
        ['rpc', 'alarm'],
        ['alarm', 'rpc'],
      ] as const) {
        const env = makeEnv({ SHOPIFY_SESSION_ENCRYPTION_KEYS: 'bm90IGEga2V5' })
        const { object, data, report } = setup({ now: () => now }, env)
        data.set('record', { v: 1, shop: SHOP, pairObtainedAt: NOW } satisfies ShopRecord)
        for (const step of order) {
          if (step === 'rpc') {
            yield* Effect.promise(() =>
              expect(object.getSession({ shop: SHOP, caller: 'library' })).rejects.toThrow(/entry 1/),
            )
          } else {
            yield* Effect.promise(() => object.alarm())
          }
          now += 5000
        }
        expect(report.mock.calls.map(([, context]) => context.code)).toEqual(['keyring'])
      }
    }),
  )

  it.effect('migrates a legacy token when migrateLegacy says so', () =>
    Effect.gen(function* () {
      const migrateLegacy = vi.fn(() => false)
      const { object, data, fetch } = setup({ migrateLegacy, legacyCutoff: NOW + 86_400_000 })
      yield* Effect.promise(() =>
        object.putSession({ shop: SHOP, session: { shop: SHOP, accessToken: 'shpat_legacy' } }),
      )
      expect(yield* Effect.promise(() => object.describe({ shop: SHOP }))).toMatchObject({ source: 'legacy_exchange' })

      const later = setup({ migrateLegacy, now: () => NOW + 10 * MINUTE })
      later.data.set('record', data.get('record'))
      yield* Effect.promise(() => later.object.alarm())
      expect(later.fetch).not.toHaveBeenCalled()

      migrateLegacy.mockReturnValue(true)
      yield* Effect.promise(() => later.object.alarm())
      expect(yield* Effect.promise(() => later.object.describe({ shop: SHOP }))).toMatchObject({ source: 'migrate' })
      expect(fetch).not.toHaveBeenCalled()
    }),
  )
})
