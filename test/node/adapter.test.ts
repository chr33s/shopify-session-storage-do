import { Session } from '@shopify/shopify-api'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'

import { DurableObjectSessionStorage } from '../../src/adapter.js'
import { DEFAULT_LOCATION_HINT, ISSUED } from '../../src/types.js'
import type { GetSessionInput, GetSessionResult, ShopSessionStatus, ShopSessionsRpc } from '../../src/types.js'
import { SHOP as CORE_SHOP, makeHarness, thrown } from './core/fakes.js'

import { rejects } from './support/effect.js'

const SHOP = 'cool-shop.myshopify.com'
const ID = `offline_${SHOP}`
const HOUR = 60 * 60 * 1000
const EXPIRES = Date.UTC(2026, 9, 22, 12)

type Method = keyof ShopSessionsRpc
type Input = Parameters<ShopSessionsRpc[Method]>[0]
/** What a fake object answers: anything, so tests can also answer what no object would. */
// oxlint-disable-next-line quality/no-unknown-returns -- a fake's answer is deliberately unchecked
type Handler<M extends Method> = (input: Parameters<ShopSessionsRpc[M]>[0], stub: number) => unknown
type Handlers = { [M in Method]?: Handler<M> }
type Call = { stub: number; shop: string; method: Method; input: Input }

const METHODS: Array<Method> = [
  'getSession',
  'putSession',
  'reportUnauthorized',
  'destroy',
  'importLegacy',
  'rollover',
  'describe',
]

function fakeNamespace(handlers: Handlers = {}) {
  const calls: Array<Call> = []
  const gets: Array<{ name: string; options: unknown }> = []
  let stubs = 0
  const namespace = {
    idFromName(name: string) {
      return { name }
    },
    get(id: never, options?: { locationHint?: string }) {
      const { name } = id as { name: string }
      gets.push({ name, options })
      const stub = ++stubs
      return Object.fromEntries(
        METHODS.map((method) => [
          method,
          async (input: Input) => {
            calls.push({ stub, shop: name, method, input: structuredClone(input) })
            const handler: Handler<Method> | undefined = handlers[method]
            if (!handler) {
              throw new Error(`unexpected ${method}`)
            }
            return handler(input, stub)
          },
        ]),
      )
    },
  }
  return { namespace, calls, gets }
}

function storageFor(handlers: Handlers = {}, options: { locationHint?: string; allowMyshopifyIo?: boolean } = {}) {
  const fake = fakeNamespace(handlers)
  return { ...fake, storage: new DurableObjectSessionStorage({ namespace: fake.namespace, ...options }) }
}

const ok = (overrides: Partial<{ scope: string; expires: number }> = {}, tokenFp = 'fp-1'): GetSessionResult => ({
  status: 'ok',
  session: { shop: SHOP, scope: 'read_products', accessToken: 'shpat_access', expires: EXPIRES, ...overrides },
  tokenFp,
})

function infraError(flags: { retryable?: boolean; overloaded?: boolean }) {
  return Object.assign(new Error('Durable Object reset because its code was updated'), flags)
}

function tagOf(session: Session) {
  return Object.getOwnPropertyDescriptor(session, ISSUED)
}

describe('constructor', () => {
  it('does no I/O', () => {
    let touched = 0
    const namespace = {
      idFromName: () => touched++,
      get: () => touched++,
    }
    new DurableObjectSessionStorage({ namespace })
    expect(touched).toBe(0)
  })

  it('requires a namespace', () => {
    // Options a JavaScript caller could pass despite the types.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    expect(() => new DurableObjectSessionStorage({} as never)).toThrow(/namespace/)
  })

  it.effect('places objects with the default location hint, or the given one', () =>
    Effect.gen(function* () {
      const a = storageFor({ getSession: () => ({ status: 'none' }) })
      yield* Effect.promise(() => a.storage.loadSession(ID))
      expect(a.gets).toEqual([{ name: SHOP, options: { locationHint: DEFAULT_LOCATION_HINT } }])

      const b = storageFor({ getSession: () => ({ status: 'none' }) }, { locationHint: 'weur' })
      yield* Effect.promise(() => b.storage.loadSession(ID))
      expect(b.gets).toEqual([{ name: SHOP, options: { locationHint: 'weur' } }])
    }),
  )
})

describe('loadSession', () => {
  it.effect('maps ok to an offline Session with the access token and expiry', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ getSession: () => ok() })
      const session = yield* Effect.promise(() => storage.loadSession(ID))

      expect(calls).toEqual([{ stub: 1, shop: SHOP, method: 'getSession', input: { shop: SHOP, caller: 'library' } }])
      expect(session).toBeInstanceOf(Session)
      expect(session).toMatchObject({
        id: ID,
        shop: SHOP,
        state: '',
        isOnline: false,
        scope: 'read_products',
        accessToken: 'shpat_access',
      })
      expect(session!.expires).toBeInstanceOf(Date)
      expect(session!.expires!.getTime()).toBe(EXPIRES)
      expect(session!.refreshToken).toBeUndefined()
      expect(session!.refreshTokenExpires).toBeUndefined()
      expect(session!.toPropertyArray(true).map(([key]) => key)).toEqual([
        'id',
        'shop',
        'state',
        'isOnline',
        'scope',
        'expires',
        'accessToken',
      ])
    }),
  )

  it.effect('maps a legacy token to a Session without expires', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({
        getSession: () => ({ status: 'ok', session: { shop: SHOP, accessToken: 'shpat_legacy' }, tokenFp: 'fp-l' }),
      })
      const session = yield* Effect.promise(() => storage.loadSession(ID))
      expect(session!.accessToken).toBe('shpat_legacy')
      expect(session!.expires).toBeUndefined()
      expect(session!.scope).toBeUndefined()
      expect(session!.isActive(undefined, 5 * 60 * 1000)).toBe(true)
    }),
  )

  it.effect.each([
    ['none', { status: 'none' }],
    ['needs_reauth', { status: 'needs_reauth', since: EXPIRES, reason: 'refresh_rejected' }],
  ] as const)('maps %s to undefined', ([_name, result]) =>
    Effect.gen(function* () {
      const { storage } = storageFor({ getSession: () => result })
      expect(yield* Effect.promise(() => storage.loadSession(ID))).toBeUndefined()
    }),
  )

  it.effect.each(['token_endpoint', 'unreadable', 'legacy_unusable', 'import_failed'] as const)(
    'maps tokenless (%s) to a Session without an access token',
    (reason) =>
      Effect.gen(function* () {
        const { storage } = storageFor({
          getSession: () => ({
            status: 'tokenless',
            reason,
            scope: 'read_orders',
            expires: EXPIRES,
            retryAfterMs: 5000,
          }),
        })
        const session = yield* Effect.promise(() => storage.loadSession(ID))
        expect(session).toBeInstanceOf(Session)
        expect(session).toMatchObject({ id: ID, shop: SHOP, state: '', isOnline: false, scope: 'read_orders' })
        expect(session!.accessToken).toBeUndefined()
        expect(session!.expires!.getTime()).toBe(EXPIRES)
        expect(session!.isActive(undefined)).toBe(false)
        expect(tagOf(session!)?.value).toEqual({ tokenFp: '' })
      }),
  )

  it.effect('omits expires on a tokenless session when the object gives none', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({ getSession: () => ({ status: 'tokenless', reason: 'unreadable' }) })
      const session = yield* Effect.promise(() => storage.loadSession(ID))
      expect(session!.expires).toBeUndefined()
      expect(session!.scope).toBeUndefined()
      expect(session!.accessToken).toBeUndefined()
    }),
  )

  it.effect('tags the session non-enumerably with the token fingerprint', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({ getSession: () => ok({}, 'fp-xyz') })
      const session = (yield* Effect.promise(() => storage.loadSession(ID)))!
      const descriptor = tagOf(session)
      expect(descriptor).toMatchObject({ value: { tokenFp: 'fp-xyz' }, enumerable: false })
      expect(Object.keys(session)).not.toContain(String(ISSUED))
      expect(session.toPropertyArray(true).flat()).not.toContain('fp-xyz')
      expect(JSON.stringify(session)).not.toContain('fp-xyz')
      expect(JSON.stringify(session.toObject())).not.toContain('fp-xyz')
      // Spreading drops the non-enumerable tag, as an app copying a session would.
      // oxlint-disable-next-line typescript/no-misused-spread
      expect(Object.getOwnPropertySymbols({ ...session })).toEqual([])
      // The tag doesn't affect Session equality.
      expect(session.equals(new Session(session.toObject()))).toBe(true)
    }),
  )

  it.effect.each([
    'cool-shop_12345',
    'offline_',
    'offline_evil.com',
    'offline_cool-shop.myshopify.com.evil.com',
    'offline_cool-shop.myshopify.io',
    'online_cool-shop.myshopify.com',
    '',
  ])('answers undefined for %j without calling the namespace', (id) =>
    Effect.gen(function* () {
      const { storage, calls, gets } = storageFor()
      expect(yield* Effect.promise(() => storage.loadSession(id))).toBeUndefined()
      expect(calls).toEqual([])
      expect(gets).toEqual([])
    }),
  )

  it.effect('routes non-canonical ids to the canonical shop', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ getSession: () => ok() })
      const session = yield* Effect.promise(() => storage.loadSession('offline_Cool-Shop.myshopify.com'))
      expect(calls[0]).toMatchObject({ shop: SHOP, input: { shop: SHOP } })
      expect(session!.id).toBe(ID)
    }),
  )

  it.effect('accepts myshopify.io shops when allowed', () =>
    Effect.gen(function* () {
      const shop = 'dev-shop.myshopify.io'
      const { storage, calls } = storageFor(
        { getSession: () => ({ status: 'ok', session: { shop, accessToken: 'a' }, tokenFp: 'f' }) },
        { allowMyshopifyIo: true },
      )
      const session = yield* Effect.promise(() => storage.loadSession(`offline_${shop}`))
      expect(calls[0]).toMatchObject({ shop, input: { shop } })
      expect(session).toMatchObject({ id: `offline_${shop}`, shop })
    }),
  )

  it.effect('throws on a status it does not know', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({ getSession: () => ({ status: 'mystery' }) })
      yield* rejects(() => storage.loadSession(ID), /unexpected getSession status mystery/)
    }),
  )
})

describe('a failed lazy import, through the real core', () => {
  it.effect('gives the library a session without a token and the app unavailable(import_failed)', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      const core = h.core
      // The object's RPC as the adapter sees it: a Promise, with values structured-cloned both ways.
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      const namespace = {
        idFromName: (name: string) => ({ name }),
        get: () => ({
          getSession: async (input: GetSessionInput) =>
            structuredClone(await run(core.getSession(structuredClone(input)))),
        }),
      }
      const storage = new DurableObjectSessionStorage({ namespace })
      const id = `offline_${CORE_SHOP}`

      h.legacyKv!.failNext = { op: 'get', error: new Error('KV GET failed: 503') }
      const session = yield* Effect.promise(() => storage.loadSession(id))
      expect(session).toBeInstanceOf(Session)
      expect(session?.accessToken).toBeUndefined()
      expect(tagOf(session!)?.value).toEqual({ tokenFp: '' })

      h.legacyKv!.failNext = { op: 'get', error: new Error('KV GET failed: 503') }
      expect(yield* Effect.promise(() => storage.loadOfflineSession(CORE_SHOP))).toEqual({
        status: 'unavailable',
        reason: 'import_failed',
      })

      // The explicit RPC, which the backfill counts, still throws.
      h.legacyKv!.failNext = { op: 'get', error: new Error('KV GET failed: 503') }
      const error = yield* thrown(core.importLegacy({ shop: CORE_SHOP }))
      expect(error).toBeInstanceOf(Error)
      expect(error).toHaveProperty('message', expect.stringContaining('KV GET failed'))
    }),
  )
})

describe('RPC retries', () => {
  it.effect('retries a retryable error once with a fresh stub', () =>
    Effect.gen(function* () {
      let attempts = 0
      const { storage, calls, gets } = storageFor({
        getSession: () => {
          if (attempts++ === 0) {
            throw infraError({ retryable: true })
          }
          return ok()
        },
      })
      const session = yield* Effect.promise(() => storage.loadSession(ID))
      expect(session!.accessToken).toBe('shpat_access')
      expect(gets).toHaveLength(2)
      expect(calls.map((call) => call.stub)).toEqual([1, 2])
    }),
  )

  it.effect('gives up after the second retryable error', () =>
    Effect.gen(function* () {
      let attempts = 0
      const { storage, gets } = storageFor({
        getSession: () => {
          throw infraError({ retryable: true, ...(attempts++ > 0 && { overloaded: false }) })
        },
      })
      yield* rejects(() => storage.loadSession(ID), /reset/)
      expect(gets).toHaveLength(2)
    }),
  )

  it.effect.each([
    ['overloaded', { retryable: true, overloaded: true }],
    ['not retryable', { retryable: false }],
    ['a plain error', {}],
  ] as const)('does not retry %s', ([_name, flags]) =>
    Effect.gen(function* () {
      const { storage, gets } = storageFor({
        getSession: () => {
          throw infraError(flags)
        },
      })
      yield* rejects(() => storage.loadSession(ID), /reset/)
      expect(gets).toHaveLength(1)
    }),
  )

  it.effect('retries other methods the same way', () =>
    Effect.gen(function* () {
      let attempts = 0
      const { storage, calls } = storageFor({
        destroy: () => {
          if (attempts++ === 0) {
            throw infraError({ retryable: true })
          }
          return { status: 'deleted' }
        },
      })
      expect(yield* Effect.promise(() => storage.deleteShop(SHOP))).toEqual({ status: 'deleted' })
      expect(calls.map((call) => [call.method, call.stub])).toEqual([
        ['destroy', 1],
        ['destroy', 2],
      ])
    }),
  )
})

describe('storeSession', () => {
  const fresh = (overrides: Partial<ConstructorParameters<typeof Session>[0]> = {}) =>
    new Session({
      id: ID,
      shop: SHOP,
      state: 'state-x',
      isOnline: false,
      scope: 'read_products,write_products',
      accessToken: 'shpat_new',
      expires: new Date(EXPIRES),
      refreshToken: 'shprt_new',
      refreshTokenExpires: new Date(EXPIRES + 90 * 24 * HOUR),
      ...overrides,
    })

  it.effect('sends a plain copy of a library session without an issued tag', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ putSession: () => ({ status: 'stored' }) })
      expect(yield* Effect.promise(() => storage.storeSession(fresh()))).toBe(true)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ shop: SHOP, method: 'putSession' })
      expect(calls[0]!.input).toEqual({
        shop: SHOP,
        session: {
          shop: SHOP,
          isOnline: false,
          scope: 'read_products,write_products',
          accessToken: 'shpat_new',
          expires: EXPIRES,
          refreshToken: 'shprt_new',
          refreshTokenExpires: EXPIRES + 90 * 24 * HOUR,
        },
      })
      expect(calls[0]!.input).not.toHaveProperty('issued')
    }),
  )

  it.effect('omits fields the session lacks', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ putSession: () => ({ status: 'stored' }) })
      yield* Effect.promise(() =>
        storage.storeSession(new Session({ id: ID, shop: SHOP, state: '', isOnline: false, accessToken: 'shpat_l' })),
      )
      expect(calls[0]!.input).toEqual({ shop: SHOP, session: { shop: SHOP, isOnline: false, accessToken: 'shpat_l' } })
    }),
  )

  it.effect('strips the refresh token from the caller’s session after storing', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({ putSession: () => ({ status: 'stored' }) })
      const session = fresh()
      yield* Effect.promise(() => storage.storeSession(session))
      expect(session.refreshToken).toBeUndefined()
      expect(session.refreshTokenExpires).toBeUndefined()
      expect(session.toPropertyArray(true).map(([key]) => key)).not.toContain('refreshToken')
      expect(session.accessToken).toBe('shpat_new')
    }),
  )

  it.effect('strips the refresh token even when the RPC throws', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({
        putSession: () => {
          throw new Error('boom')
        },
      })
      const session = fresh()
      yield* rejects(() => storage.storeSession(session), 'boom')
      expect(session.refreshToken).toBeUndefined()
      expect(session.refreshTokenExpires).toBeUndefined()
    }),
  )

  it.effect('sends the issued tag for a session it handed out (app write-back)', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({
        getSession: () => ok({}, 'fp-issued'),
        putSession: () => ({ status: 'merged' }),
      })
      const session = (yield* Effect.promise(() => storage.loadSession(ID)))!
      session.scope = 'read_products,write_orders'
      yield* Effect.promise(() => storage.storeSession(session))
      expect(calls[1]!.input).toEqual({
        shop: SHOP,
        session: {
          shop: SHOP,
          isOnline: false,
          scope: 'read_products,write_orders',
          accessToken: 'shpat_access',
          expires: EXPIRES,
        },
        issued: { tokenFp: 'fp-issued' },
      })
    }),
  )

  it.effect('sends the issued tag when invalidateAccessToken writes the session back without its token', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({
        getSession: () => ok({}, 'fp-issued'),
        putSession: () => ({ status: 'stored' }),
      })
      const session = (yield* Effect.promise(() => storage.loadSession(ID)))!
      session.accessToken = undefined
      yield* Effect.promise(() => storage.storeSession(session))
      expect(calls[1]!.input).toEqual({
        shop: SHOP,
        session: { shop: SHOP, isOnline: false, scope: 'read_products', expires: EXPIRES },
        issued: { tokenFp: 'fp-issued' },
      })
    }),
  )

  it.effect('sends the empty tag for a tokenless session written back', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({
        getSession: () => ({ status: 'tokenless', reason: 'token_endpoint' }),
        putSession: () => ({ status: 'ignored_stale' }),
      })
      const session = (yield* Effect.promise(() => storage.loadSession(ID)))!
      yield* Effect.promise(() => storage.storeSession(session))
      expect(calls[1]!.input).toMatchObject({ issued: { tokenFp: '' } })
    }),
  )

  it.effect('treats a copy of an issued session as a new library session (the tag does not survive copying)', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ getSession: () => ok(), putSession: () => ({ status: 'stored' }) })
      const session = (yield* Effect.promise(() => storage.loadSession(ID)))!
      // A copy loses the tag (and the prototype), as an app rebuilding a session would.
      // oxlint-disable-next-line typescript/no-misused-spread
      yield* Effect.promise(() => storage.storeSession(new Session({ ...session })))
      expect(calls[1]!.input).not.toHaveProperty('issued')
    }),
  )

  it.effect('canonicalises the shop', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ putSession: () => ({ status: 'stored' }) })
      yield* Effect.promise(() =>
        storage.storeSession(fresh({ id: 'offline_Cool-Shop.myshopify.com', shop: 'Cool-Shop.myshopify.com' })),
      )
      expect(calls[0]).toMatchObject({ shop: SHOP, input: { shop: SHOP, session: { shop: SHOP } } })
    }),
  )

  it.effect('rejects online sessions without calling the namespace', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor()
      const online = new Session({ id: `${SHOP}_42`, shop: SHOP, state: '', isOnline: true, accessToken: 'a' })
      yield* rejects(() => storage.storeSession(online), /online sessions are not supported/)
      expect(calls).toEqual([])
    }),
  )

  it.effect.each([
    ['an id that is not offline_<shop>', { id: `${SHOP}_42` }],
    ['an id for another shop', { id: 'offline_other-shop.myshopify.com' }],
    ['an invalid shop', { id: 'offline_evil.com', shop: 'evil.com' }],
  ] as const)('rejects %s without calling the namespace', ([_name, overrides]) =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor()
      const session = fresh(overrides)
      yield* rejects(() => storage.storeSession(session), /offline session/)
      expect(calls).toEqual([])
    }),
  )
})

describe('findSessionsByShop', () => {
  it.effect('returns the offline session when it has an access token', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ getSession: () => ok() })
      const sessions = yield* Effect.promise(() => storage.findSessionsByShop(SHOP))
      expect(sessions).toHaveLength(1)
      expect(sessions[0]).toMatchObject({ id: ID, accessToken: 'shpat_access' })
      expect(calls[0]!.input).toEqual({ shop: SHOP, caller: 'library' })
    }),
  )

  it.effect.each([
    ['none', { status: 'none' }],
    ['needs_reauth', { status: 'needs_reauth', since: 1, reason: 'no_refresh_token' }],
    ['tokenless', { status: 'tokenless', reason: 'unreadable', scope: 'read_products' }],
  ] as const)('returns [] for %s', ([_name, result]) =>
    Effect.gen(function* () {
      const { storage } = storageFor({ getSession: () => result })
      expect(yield* Effect.promise(() => storage.findSessionsByShop(SHOP))).toEqual([])
    }),
  )

  it.effect('returns [] for an invalid shop without calling the namespace', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor()
      expect(yield* Effect.promise(() => storage.findSessionsByShop('evil.com'))).toEqual([])
      expect(calls).toEqual([])
    }),
  )
})

describe('deleteSession / deleteSessions', () => {
  it.effect('destroys the shop of an offline id', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ destroy: () => ({ status: 'deleted' }) })
      expect(yield* Effect.promise(() => storage.deleteSession(ID))).toBe(true)
      expect(calls).toEqual([{ stub: 1, shop: SHOP, method: 'destroy', input: { shop: SHOP } }])
    }),
  )

  it.effect('answers true for ids it never stores, without calling the namespace', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor()
      expect(yield* Effect.promise(() => storage.deleteSession(`${SHOP}_42`))).toBe(true)
      expect(yield* Effect.promise(() => storage.deleteSession('offline_evil.com'))).toBe(true)
      expect(calls).toEqual([])
    }),
  )

  it.effect('destroys each shop once', () =>
    Effect.gen(function* () {
      const other = 'other-shop.myshopify.com'
      const { storage, calls } = storageFor({ destroy: () => ({ status: 'deleted' }) })
      expect(
        yield* Effect.promise(() => storage.deleteSessions([ID, `offline_${other}`, ID, `${SHOP}_42`, 'junk'])),
      ).toBe(true)
      expect(calls.map((call) => call.input)).toEqual([{ shop: SHOP }, { shop: other }])
    }),
  )

  it.effect('propagates a failed destroy', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({
        destroy: () => {
          throw new Error('down')
        },
      })
      yield* rejects(() => storage.deleteSessions([ID]), 'down')
    }),
  )
})

describe('loadOfflineSession', () => {
  it.effect('maps ok to a tagged session and asks as the app', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ getSession: () => ok({}, 'fp-app') })
      const result = yield* Effect.promise(() => storage.loadOfflineSession(SHOP))
      expect(calls[0]!.input).toEqual({ shop: SHOP, caller: 'app' })
      expect(result.status).toBe('ok')
      const session = result.status === 'ok' ? result.session : undefined
      expect(session).toBeDefined()
      expect(session).toBeInstanceOf(Session)
      expect(session).toMatchObject({ id: ID, shop: SHOP, accessToken: 'shpat_access', isOnline: false })
      expect(session!.refreshToken).toBeUndefined()
      expect(tagOf(session!)).toMatchObject({ value: { tokenFp: 'fp-app' }, enumerable: false })
    }),
  )

  it.effect('passes an app token through as source app_token, tagged so reportUnauthorized can drop it', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({
        getSession: () => ({ ...ok({}, 'fp-app-token'), source: 'app_token' }),
        reportUnauthorized: () => ({ status: 'marked' }),
      })
      const result = yield* Effect.promise(() => storage.loadOfflineSession(SHOP))
      expect(result).toMatchObject({ status: 'ok', source: 'app_token' })
      expect(result.status).toBe('ok')
      if (result.status === 'ok') {
        yield* Effect.promise(() => storage.reportUnauthorized(result.session))
      }
      expect(calls[1]).toMatchObject({ method: 'reportUnauthorized', input: { shop: SHOP, tokenFp: 'fp-app-token' } })
    }),
  )

  it.effect('leaves source off a chain token', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({ getSession: () => ok() })
      expect(yield* Effect.promise(() => storage.loadOfflineSession(SHOP))).not.toHaveProperty('source')
    }),
  )

  it.effect('forwards minValidityMs and canonicalises the shop', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ getSession: () => ok() })
      yield* Effect.promise(() =>
        storage.loadOfflineSession(' Cool-Shop.myshopify.com ', { minValidityMs: 20 * 60 * 1000 }),
      )
      expect(calls[0]).toMatchObject({ shop: SHOP, input: { shop: SHOP, caller: 'app', minValidityMs: 1_200_000 } })
    }),
  )

  it.effect('maps none', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({ getSession: () => ({ status: 'none' }) })
      expect(yield* Effect.promise(() => storage.loadOfflineSession(SHOP))).toEqual({ status: 'none' })
    }),
  )

  it.effect('maps needs_reauth with since as a Date', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({
        getSession: () => ({ status: 'needs_reauth', since: EXPIRES, reason: 'legacy_rejected' }),
      })
      expect(yield* Effect.promise(() => storage.loadOfflineSession(SHOP))).toEqual({
        status: 'needs_reauth',
        since: new Date(EXPIRES),
        reason: 'legacy_rejected',
      })
    }),
  )

  it.effect.each(['token_endpoint', 'unreadable', 'legacy_unusable', 'import_failed'] as const)(
    'maps tokenless (%s) to unavailable',
    (reason) =>
      Effect.gen(function* () {
        const { storage } = storageFor({
          getSession: () => ({
            status: 'tokenless',
            reason,
            scope: 'read_products',
            expires: EXPIRES,
            retryAfterMs: 7000,
          }),
        })
        expect(yield* Effect.promise(() => storage.loadOfflineSession(SHOP))).toEqual({
          status: 'unavailable',
          reason,
          retryAfterMs: 7000,
        })
      }),
  )

  it.effect('omits retryAfterMs when the object gives none', () =>
    Effect.gen(function* () {
      const { storage } = storageFor({ getSession: () => ({ status: 'tokenless', reason: 'unreadable' }) })
      expect(yield* Effect.promise(() => storage.loadOfflineSession(SHOP))).toEqual({
        status: 'unavailable',
        reason: 'unreadable',
      })
    }),
  )

  it.effect('rejects an invalid shop without calling the namespace', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor()
      yield* rejects(() => storage.loadOfflineSession('evil.com'), /valid shop/)
      yield* rejects(() => storage.loadOfflineSession(`https://${SHOP}`), /valid shop/)
      expect(calls).toEqual([])
    }),
  )

  it.effect('rejects a non-finite minValidityMs', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor()
      yield* rejects(() => storage.loadOfflineSession(SHOP, { minValidityMs: Number.NaN }), /minValidityMs/)
      expect(calls).toEqual([])
    }),
  )
})

describe('reportUnauthorized', () => {
  it.effect('reports the fingerprint of the token the session was issued with', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({
        getSession: () => ok({}, 'fp-401'),
        reportUnauthorized: () => ({ status: 'marked' }),
      })
      const session = (yield* Effect.promise(() => storage.loadSession(ID)))!
      expect(yield* Effect.promise(() => storage.reportUnauthorized(session))).toBeUndefined()
      expect(calls[1]).toMatchObject({
        shop: SHOP,
        method: 'reportUnauthorized',
        input: { shop: SHOP, tokenFp: 'fp-401' },
      })
    }),
  )

  it.effect('still works after the library cleared the access token', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({
        getSession: () => ok({}, 'fp-401'),
        reportUnauthorized: () => ({ status: 'ignored_stale' }),
      })
      const result = yield* Effect.promise(() => storage.loadOfflineSession(SHOP))
      const session = result.status === 'ok' ? result.session : undefined
      expect(session).toBeDefined()
      session!.accessToken = undefined
      yield* Effect.promise(() => storage.reportUnauthorized(session!))
      expect(calls[1]!.input).toEqual({ shop: SHOP, tokenFp: 'fp-401' })
    }),
  )

  it.effect('rejects a session this storage did not issue', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor()
      const session = new Session({ id: ID, shop: SHOP, state: '', isOnline: false, accessToken: 'shpat_x' })
      yield* rejects(() => storage.reportUnauthorized(session), /loaded from this storage/)
      expect(calls).toEqual([])
    }),
  )

  it.effect('rejects a tokenless session', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ getSession: () => ({ status: 'tokenless', reason: 'unreadable' }) })
      const session = (yield* Effect.promise(() => storage.loadSession(ID)))!
      yield* rejects(() => storage.reportUnauthorized(session), /access token/)
      expect(calls.map((call) => call.method)).toEqual(['getSession'])
    }),
  )

  it.effect('rejects an issued session whose shop was changed to an invalid one', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ getSession: () => ok() })
      const session = (yield* Effect.promise(() => storage.loadSession(ID)))!
      session.shop = 'evil.com'
      yield* rejects(() => storage.reportUnauthorized(session), /valid shop/)
      expect(calls).toHaveLength(1)
    }),
  )
})

describe('deleteShop', () => {
  it.effect('destroys with the uninstall time in ms', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ destroy: () => ({ status: 'kept_newer_install' }) })
      const result = yield* Effect.promise(() => storage.deleteShop(SHOP, { uninstalledAt: new Date(EXPIRES) }))
      expect(result).toEqual({ status: 'kept_newer_install' })
      expect(calls).toEqual([{ stub: 1, shop: SHOP, method: 'destroy', input: { shop: SHOP, uninstalledAt: EXPIRES } }])
    }),
  )

  it.effect('accepts the uninstall time as epoch ms from a JS caller', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ destroy: () => ({ status: 'deleted' }) })
      // A JavaScript caller's ms epoch where a Date belongs, e.g. `Date.parse(triggeredAt)`.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion, quality/no-chained-type-assertions
      const uninstalledAt = EXPIRES as unknown as Date
      expect(yield* Effect.promise(() => storage.deleteShop(SHOP, { uninstalledAt }))).toEqual({ status: 'deleted' })
      expect(calls[0]!.input).toEqual({ shop: SHOP, uninstalledAt: EXPIRES })
    }),
  )

  it.effect('destroys unconditionally without an uninstall time', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ destroy: () => ({ status: 'deleted' }) })
      expect(yield* Effect.promise(() => storage.deleteShop(SHOP))).toEqual({ status: 'deleted' })
      expect(calls[0]!.input).toEqual({ shop: SHOP })
    }),
  )

  it.effect('rejects an invalid shop or date without calling the namespace', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor()
      yield* rejects(() => storage.deleteShop('nope'), /valid shop/)
      yield* rejects(() => storage.deleteShop(SHOP, { uninstalledAt: new Date('garbage') }), /uninstalledAt/)
      expect(calls).toEqual([])
    }),
  )
})

describe('describe', () => {
  it.effect('passes the object’s status through', () =>
    Effect.gen(function* () {
      const status: ShopSessionStatus = {
        shop: SHOP,
        exists: true,
        state: 'ok',
        source: 'refresh',
        nextAlarmAt: null,
        keyring: { kids: ['kid-a'] },
        credentials: { credFp: 'fp' },
      }
      const { storage, calls } = storageFor({ describe: () => status })
      expect(yield* Effect.promise(() => storage.describe('COOL-SHOP.myshopify.com'))).toEqual(status)
      expect(calls[0]).toMatchObject({ shop: SHOP, method: 'describe', input: { shop: SHOP } })
    }),
  )

  it.effect('rejects an invalid shop without calling the namespace', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor()
      yield* rejects(() => storage.describe(''), /valid shop/)
      expect(calls).toEqual([])
    }),
  )
})

describe('rollover', () => {
  it.effect('sends obtainedBefore as a ms epoch and passes the answer through', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor({ rollover: () => ({ status: 'rolled', source: 'refresh' }) })
      const result = yield* Effect.promise(() =>
        storage.rollover('COOL-SHOP.myshopify.com', { obtainedBefore: new Date(EXPIRES) }),
      )
      expect(result).toEqual({ status: 'rolled', source: 'refresh' })
      expect(calls[0]).toMatchObject({ shop: SHOP, method: 'rollover', input: { shop: SHOP, obtainedBefore: EXPIRES } })
    }),
  )

  it.effect('rejects an invalid shop or time without calling the namespace', () =>
    Effect.gen(function* () {
      const { storage, calls } = storageFor()
      yield* rejects(() => storage.rollover('', { obtainedBefore: new Date() }), /valid shop/)
      yield* rejects(() => storage.rollover(SHOP, { obtainedBefore: new Date('garbage') }), /obtainedBefore/)
      // A JavaScript caller's ms epoch where a Date belongs.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion, quality/no-chained-type-assertions
      yield* rejects(() => storage.rollover(SHOP, { obtainedBefore: EXPIRES as unknown as Date }), /obtainedBefore/)
      expect(calls).toEqual([])
    }),
  )
})

describe('package entry', () => {
  it.effect('loads in plain Node (no cloudflare:workers) and exposes the public API', () =>
    Effect.gen(function* () {
      const entry = yield* Effect.promise(() => import('../../src/index.js'))
      expect(entry.DurableObjectSessionStorage).toBe(DurableObjectSessionStorage)
      expect(typeof entry.migrateLegacySessions).toBe('function')
      expect(typeof entry.validateKeyring).toBe('function')
      expect(entry.canonicalShop(' Cool-Shop.myshopify.com/ ')).toBe(SHOP)
      expect(entry.ISSUED).toBe(Symbol.for('@chr33s/shopify-session-storage-do'))
      expect(entry.DEFAULT_LOCATION_HINT).toBe('enam')
      expect(entry.DEFAULT_REGISTRY_PREFIX).toBe('shop-session:')
      expect(entry.DEFAULT_BACKFILL_CURSOR_KEY).toBe('shop-sessions:backfill-cursor')
      expect(typeof entry.rolloverShops).toBe('function')
      expect(entry.DEFAULT_ROLLOVER_REQUEST_KEY).toBe('shop-sessions:rollover')
      expect(entry.DEFAULT_ROLLOVER_STATE_KEY).toBe('shop-sessions:rollover-state')
    }),
  )
})
