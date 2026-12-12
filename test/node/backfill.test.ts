import { describe, expect, it, vi } from '@effect/vitest'
import { Effect } from 'effect'

import { DEFAULT_BACKFILL_CURSOR_KEY, migrateLegacySessions } from '../../src/backfill.js'
import type { MigrateLegacySessionsOptions } from '../../src/backfill.js'
import { DEFAULT_LOCATION_HINT } from '../../src/types.js'
import type { ImportLegacyResult } from '../../src/types.js'

import { rejects } from './support/effect.js'

const CURSOR_KEY = DEFAULT_BACKFILL_CURSOR_KEY
const LEGACY_PREFIX = 'offline_'

const shopName = (i: number) => `shop-${String(i).padStart(3, '0')}.myshopify.com`
const keyOf = (shop: string) => `offline_${shop}`
const shops = (n: number) => Array.from({ length: n }, (_, i) => shopName(i))

type ListCall = { prefix?: string; cursor?: string; limit?: number }

/** KV with name-ordered listing and position cursors (stable across deletes, like Cloudflare's). */
function fakeKv(initial: Record<string, string> = {}, options: { pageSize?: number; onList?: () => void } = {}) {
  const store = new Map(Object.entries(initial))
  const lists: Array<ListCall> = []
  const puts: Array<{ key: string; value: string }> = []
  const deletes: Array<string> = []
  const kv = {
    // oxlint-disable-next-line quality/no-unknown-returns -- KV's json reader returns whatever JSON was stored
    async get(key: string, _type: 'json'): Promise<unknown> {
      const value = store.get(key)
      const parsed: unknown = value === undefined ? null : JSON.parse(value)
      return parsed
    },
    async put(key: string, value: string) {
      puts.push({ key, value })
      store.set(key, value)
    },
    async delete(key: string) {
      deletes.push(key)
      store.delete(key)
    },
    async list(opts: ListCall = {}) {
      lists.push({ ...opts })
      options.onList?.()
      const limit = Math.min(opts.limit ?? 1000, options.pageSize ?? 1000)
      const after = opts.cursor ? atob(opts.cursor) : ''
      const matching = [...store.keys()].filter((key) => key.startsWith(opts.prefix ?? '') && key > after).sort()
      const page = matching.slice(0, limit)
      const complete = matching.length <= limit
      return {
        keys: page.map((name) => ({ name })),
        list_complete: complete,
        ...(!complete && { cursor: btoa(page.at(-1) ?? after) }),
      }
    },
  }
  return { kv, store, lists, puts, deletes }
}

function legacyKv(shopList: Array<string>, extra: Record<string, string> = {}, options?: Parameters<typeof fakeKv>[1]) {
  return fakeKv({ ...Object.fromEntries(shopList.map((shop) => [keyOf(shop), '[]'])), ...extra }, options)
}

type ImportHandler = (shop: string, attempt: number) => ImportLegacyResult | Promise<ImportLegacyResult>

/** Durable Objects whose importLegacy answers via `handler` (default: import and delete the KV key). */
function fakeNamespace(store: Map<string, string>, handler?: ImportHandler) {
  const imports: Array<string> = []
  const gets: Array<{ name: string; options: { locationHint?: string } | undefined }> = []
  const attempts = new Map<string, number>()
  const namespace = {
    idFromName: (name: string) => ({ name }),
    get(id: never, options?: { locationHint?: string }) {
      const { name } = id as { name: string }
      gets.push({ name, options })
      return {
        async importLegacy(input: { shop: string }) {
          expect(input.shop).toBe(name)
          imports.push(input.shop)
          const attempt = (attempts.get(input.shop) ?? 0) + 1
          attempts.set(input.shop, attempt)
          if (handler) {
            return handler(input.shop, attempt)
          }
          store.delete(keyOf(input.shop))
          return { status: 'imported' }
        },
      }
    },
  }
  return { namespace, imports, gets }
}

function run(
  kv: ReturnType<typeof fakeKv>['kv'],
  namespace: MigrateLegacySessionsOptions['namespace'],
  options: Partial<MigrateLegacySessionsOptions> = {},
) {
  return migrateLegacySessions({ kv, namespace, report: () => {}, ...options })
}

const counts = (partial: Record<string, number>) => ({
  imported: 0,
  already_present: 0,
  none: 0,
  invalid: 0,
  error: 0,
  ...partial,
})

describe('migrateLegacySessions', () => {
  it.effect('imports every listed shop and finishes the pass', () =>
    Effect.gen(function* () {
      const { kv, store, lists } = legacyKv(shops(5))
      const { namespace, imports, gets } = fakeNamespace(store)
      const result = yield* Effect.promise(() => run(kv, namespace))

      expect(result).toEqual({ attempted: 5, outcomes: counts({ imported: 5 }), done: false })
      expect(imports.sort()).toEqual(shops(5))
      expect(gets.every((get) => get.options?.locationHint === DEFAULT_LOCATION_HINT)).toBe(true)
      expect(lists).toEqual([{ prefix: 'offline_', limit: 200 }])
      expect(store.has(CURSOR_KEY)).toBe(false)
    }),
  )

  it.effect('is done after a fresh pass sees no offline_ keys', () =>
    Effect.gen(function* () {
      const { kv, store } = legacyKv(shops(3), { 'shop-session:a.myshopify.com': '' })
      const { namespace } = fakeNamespace(store)
      expect((yield* Effect.promise(() => run(kv, namespace))).done).toBe(false)
      const second = yield* Effect.promise(() => run(kv, namespace))
      expect(second).toEqual({ attempted: 0, outcomes: counts({}), done: true })
    }),
  )

  it.effect('is never done while shops stay listed (migration off keeps legacy keys)', () =>
    Effect.gen(function* () {
      const { kv, store } = legacyKv(shops(3))
      const { namespace } = fakeNamespace(store, () => ({ status: 'already_present' }))
      for (let i = 0; i < 3; i++) {
        const result = yield* Effect.promise(() => run(kv, namespace))
        expect(result).toEqual({ attempted: 3, outcomes: counts({ already_present: 3 }), done: false })
      }
    }),
  )

  it.effect('uses the given location hint', () =>
    Effect.gen(function* () {
      const { kv, store } = legacyKv(shops(1))
      const { namespace, gets } = fakeNamespace(store)
      yield* Effect.promise(() => run(kv, namespace, { locationHint: 'weur' }))
      expect(gets).toEqual([{ name: shopName(0), options: { locationHint: 'weur' } }])
    }),
  )

  describe('cursor', () => {
    it.effect('persists the cursor between runs and clears it at the end of the pass', () =>
      Effect.gen(function* () {
        const { kv, store } = legacyKv(shops(5))
        const { namespace, imports } = fakeNamespace(store, () => ({ status: 'already_present' }))

        const first = yield* Effect.promise(() => run(kv, namespace, { maxShops: 3 }))
        expect(first).toMatchObject({ attempted: 3, done: false })
        expect(store.has(CURSOR_KEY)).toBe(true)

        // The next run picks up after the shops the first one attempted.
        const second = yield* Effect.promise(() => run(kv, namespace, { maxShops: 3 }))
        expect(second).toEqual({ attempted: 2, outcomes: counts({ already_present: 2 }), done: false })
        expect(store.has(CURSOR_KEY)).toBe(false)
        expect(imports).toEqual(shops(5))

        // A new pass starts from the beginning.
        const third = yield* Effect.promise(() => run(kv, namespace, { maxShops: 3 }))
        expect(third.attempted).toBe(3)
        expect(imports.slice(5)).toEqual(shops(3))
      }),
    )

    it.effect('uses a custom cursor key', () =>
      Effect.gen(function* () {
        const { kv, store } = legacyKv(shops(3))
        const { namespace } = fakeNamespace(store, () => ({ status: 'already_present' }))
        yield* Effect.promise(() => run(kv, namespace, { maxShops: 2, cursorKey: 'my-cursor' }))
        expect(store.has('my-cursor')).toBe(true)
        expect(store.has(CURSOR_KEY)).toBe(false)
      }),
    )

    it.effect('is done when a pass spanning runs started fresh and saw no keys', () =>
      Effect.gen(function* () {
        // KV may return empty pages before the listing completes.
        const { kv, store } = fakeKv()
        const { namespace } = fakeNamespace(store)
        const list = kv.list
        let empty = 1
        kv.list = async (opts) =>
          empty-- > 0 ? { keys: [], list_complete: false, cursor: btoa(LEGACY_PREFIX) } : list(opts)
        // A zero budget stops the first run after its (empty, incomplete) page.
        const first = yield* Effect.promise(() => run(kv, namespace, { budgetMs: 0 }))
        expect(first.done).toBe(false)
        expect(store.has(CURSOR_KEY)).toBe(true)
        expect(yield* Effect.promise(() => run(kv, namespace))).toEqual({
          attempted: 0,
          outcomes: counts({}),
          done: true,
        })
      }),
    )

    it.effect('is not done when a pass spanning runs saw keys in an earlier run', () =>
      Effect.gen(function* () {
        const { kv, store } = legacyKv(shops(2), {}, { pageSize: 1 })
        const { namespace } = fakeNamespace(store)
        expect(yield* Effect.promise(() => run(kv, namespace, { maxShops: 1 }))).toMatchObject({ done: false })
        // The last key goes elsewhere between runs: the rest of the pass sees none, yet the pass saw one.
        store.delete(keyOf(shopName(1)))
        expect(yield* Effect.promise(() => run(kv, namespace))).toMatchObject({ attempted: 0, done: false })
        expect(store.has(CURSOR_KEY)).toBe(false)
        // The next pass starts fresh and finishes.
        expect((yield* Effect.promise(() => run(kv, namespace))).done).toBe(true)
      }),
    )

    it.effect('never reports done for a pass resumed from a cursor it cannot vouch for (written by hand)', () =>
      Effect.gen(function* () {
        const { kv, store } = fakeKv()
        const { namespace } = fakeNamespace(store)
        store.set(CURSOR_KEY, JSON.stringify({ cursor: btoa(LEGACY_PREFIX) }))
        expect((yield* Effect.promise(() => run(kv, namespace))).done).toBe(false)
        // The next pass starts fresh and can finish.
        expect((yield* Effect.promise(() => run(kv, namespace))).done).toBe(true)
      }),
    )

    it.effect.each([
      ['garbage JSON', 'not json'],
      ['no cursor', JSON.stringify({ startedFresh: false, sawKeys: true })],
      ['an empty cursor', JSON.stringify({ cursor: '', startedFresh: false, sawKeys: true })],
      ['a non-object', JSON.stringify(42)],
    ] as const)('starts a fresh pass when the stored state has %s', ([_name, value]) =>
      Effect.gen(function* () {
        const { kv, store, lists } = fakeKv()
        const { namespace } = fakeNamespace(store)
        store.set(CURSOR_KEY, value)
        expect((yield* Effect.promise(() => run(kv, namespace))).done).toBe(true)
        expect(lists[0]).toEqual({ prefix: 'offline_', limit: 200 })
      }),
    )

    it.effect('throws when an incomplete listing has no cursor', () =>
      Effect.gen(function* () {
        const { kv, store } = legacyKv(shops(1))
        const { namespace } = fakeNamespace(store, () => ({ status: 'already_present' }))
        kv.list = async () => ({ keys: [{ name: keyOf(shopName(0)) }], list_complete: false })
        yield* rejects(() => run(kv, namespace), /no cursor/)
      }),
    )
  })

  describe('limits', () => {
    it.effect('attempts at most maxShops, shrinking the list limit as it goes', () =>
      Effect.gen(function* () {
        const { kv, store, lists } = legacyKv(shops(10), {}, { pageSize: 3 })
        const { namespace, imports } = fakeNamespace(store, () => ({ status: 'already_present' }))
        const result = yield* Effect.promise(() => run(kv, namespace, { maxShops: 7 }))
        expect(result).toMatchObject({ attempted: 7, done: false })
        expect(imports).toEqual(shops(7))
        expect(lists.map((list) => list.limit)).toEqual([7, 4, 1])
        // The next run carries on with the rest of the pass.
        const rest = yield* Effect.promise(() => run(kv, namespace, { maxShops: 7 }))
        expect(rest).toMatchObject({ attempted: 3, done: false })
        expect(imports).toEqual(shops(10))
      }),
    )

    it.effect('caps the list limit at 1000', () =>
      Effect.gen(function* () {
        const { kv, store, lists } = legacyKv(shops(2))
        const { namespace } = fakeNamespace(store)
        yield* Effect.promise(() => run(kv, namespace, { maxShops: 5000 }))
        expect(lists[0]!.limit).toBe(1000)
      }),
    )

    it.effect('checks the budget between pages, always running the first', () =>
      Effect.gen(function* () {
        let clock = 0
        const { kv, store, lists } = legacyKv(shops(10), {}, { pageSize: 2, onList: () => (clock += 100_000) })
        const { namespace } = fakeNamespace(store, () => ({ status: 'already_present' }))
        const result = yield* Effect.promise(() => run(kv, namespace, { budgetMs: 250_000, now: () => clock }))
        // Pages end at 100 s, 200 s and 300 s; the check after the third stops the run.
        expect(lists).toHaveLength(3)
        expect(result).toMatchObject({ attempted: 6, done: false })
        expect(store.has(CURSOR_KEY)).toBe(true)

        const tight = legacyKv(shops(10), {}, { pageSize: 2 })
        const ns = fakeNamespace(tight.store, () => ({ status: 'already_present' }))
        let t = 0
        const one = yield* Effect.promise(() => run(tight.kv, ns.namespace, { budgetMs: 0, now: () => t++ }))
        expect(tight.lists).toHaveLength(1)
        expect(one.attempted).toBe(2)
      }),
    )

    it.effect('bounds concurrent importLegacy calls', () =>
      Effect.gen(function* () {
        let inFlight = 0
        let peak = 0
        const { kv, store } = legacyKv(shops(20))
        const { namespace, imports } = fakeNamespace(store, async () => {
          inFlight++
          peak = Math.max(peak, inFlight)
          await new Promise((resolve) => {
            setTimeout(resolve, 2)
          })
          inFlight--
          return { status: 'imported' }
        })
        yield* Effect.promise(() => run(kv, namespace, { concurrency: 3 }))
        expect(peak).toBe(3)
        expect(imports).toHaveLength(20)

        peak = 0
        const other = legacyKv(shops(9))
        const ns = fakeNamespace(other.store, async () => {
          inFlight++
          peak = Math.max(peak, inFlight)
          await new Promise((resolve) => {
            setTimeout(resolve, 2)
          })
          inFlight--
          return { status: 'imported' }
        })
        yield* Effect.promise(() => run(other.kv, ns.namespace))
        expect(peak).toBe(4)
      }),
    )

    it.effect.each([
      ['maxShops', { maxShops: 0 }],
      ['maxShops', { maxShops: 1.5 }],
      ['concurrency', { concurrency: 0 }],
      ['budgetMs', { budgetMs: -1 }],
      ['budgetMs', { budgetMs: Number.NaN }],
    ] as const)('rejects an invalid %s', ([name, options]) =>
      Effect.gen(function* () {
        const { kv, store, lists } = legacyKv(shops(1))
        const { namespace } = fakeNamespace(store)
        yield* rejects(() => run(kv, namespace, options), new RegExp(name))
        expect(lists).toEqual([])
      }),
    )
  })

  describe('outcomes', () => {
    it.effect('deletes unroutable and non-canonical keys as invalid without calling an object', () =>
      Effect.gen(function* () {
        const bad = ['offline_evil.com', 'offline_', 'offline_Shop-X.myshopify.com', 'offline_dev.myshopify.io']
        const { kv, store, deletes } = legacyKv(shops(2), Object.fromEntries(bad.map((key) => [key, '[]'])))
        const { namespace, imports } = fakeNamespace(store)
        const result = yield* Effect.promise(() => run(kv, namespace))
        expect(result.outcomes).toEqual(counts({ imported: 2, invalid: 4 }))
        expect(result.attempted).toBe(6)
        expect(imports.sort()).toEqual(shops(2))
        expect(deletes.sort()).toEqual([...bad, CURSOR_KEY].sort())
      }),
    )

    it.effect('routes myshopify.io keys when allowed', () =>
      Effect.gen(function* () {
        const { kv, store, deletes } = fakeKv({ 'offline_dev.myshopify.io': '[]' })
        const { namespace, imports } = fakeNamespace(store, () => ({ status: 'already_present' }))
        const result = yield* Effect.promise(() => run(kv, namespace, { allowMyshopifyIo: true }))
        expect(result.outcomes).toEqual(counts({ already_present: 1 }))
        expect(imports).toEqual(['dev.myshopify.io'])
        expect(deletes).toEqual([CURSOR_KEY])
      }),
    )

    it.effect('counts every importLegacy status', () =>
      Effect.gen(function* () {
        const statuses: Array<ImportLegacyResult['status']> = ['imported', 'already_present', 'none', 'invalid']
        const { kv, store } = legacyKv(shops(4))
        const { namespace } = fakeNamespace(store, (shop) => ({ status: statuses[Number(shop.slice(5, 8))]! }))
        const result = yield* Effect.promise(() => run(kv, namespace))
        expect(result.outcomes).toEqual(counts({ imported: 1, already_present: 1, none: 1, invalid: 1 }))
      }),
    )

    it.effect('counts a throwing object as error, keeps its key and carries on', () =>
      Effect.gen(function* () {
        const { kv, store, deletes } = legacyKv(shops(3))
        const { namespace, imports } = fakeNamespace(store, (shop) => {
          if (shop === shopName(1)) {
            throw new Error('SHOPIFY_API_SECRET is empty')
          }
          store.delete(keyOf(shop))
          return { status: 'imported' }
        })
        const result = yield* Effect.promise(() => run(kv, namespace))
        expect(result).toEqual({ attempted: 3, outcomes: counts({ imported: 2, error: 1 }), done: false })
        expect(imports.sort()).toEqual(shops(3))
        expect(store.has(keyOf(shopName(1)))).toBe(true)
        expect(deletes).toEqual([CURSOR_KEY])
      }),
    )

    it.effect('counts a failed delete of an invalid key as error', () =>
      Effect.gen(function* () {
        const { kv, store } = fakeKv({ 'offline_evil.com': '[]' })
        const { namespace } = fakeNamespace(store)
        const realDelete = kv.delete
        kv.delete = async (key: string) => {
          if (key === 'offline_evil.com') {
            throw new Error('kv down')
          }
          return realDelete(key)
        }
        expect((yield* Effect.promise(() => run(kv, namespace))).outcomes).toEqual(counts({ error: 1 }))
      }),
    )

    it.effect('retries a retryable infrastructure error once with a fresh stub', () =>
      Effect.gen(function* () {
        const { kv, store } = legacyKv(shops(2))
        const { namespace, gets } = fakeNamespace(store, (shop, attempt) => {
          if (shop === shopName(0) && attempt === 1) {
            throw Object.assign(new Error('reset'), { retryable: true })
          }
          if (shop === shopName(1)) {
            throw Object.assign(new Error('busy'), { retryable: true, overloaded: true })
          }
          return { status: 'imported' }
        })
        const result = yield* Effect.promise(() => run(kv, namespace))
        expect(result.outcomes).toEqual(counts({ imported: 1, error: 1 }))
        expect(gets.filter((get) => get.name === shopName(0))).toHaveLength(2)
        expect(gets.filter((get) => get.name === shopName(1))).toHaveLength(1)
      }),
    )
  })

  describe('report', () => {
    it.effect('reports once when at least 80% of ≥ 10 attempts were invalid or error', () =>
      Effect.gen(function* () {
        const bad = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`offline_bad-${i}.example.com`, '[]']))
        const { kv, store } = legacyKv(shops(3), bad)
        const report = vi.fn<(error: Error) => void>()
        const { namespace } = fakeNamespace(store, (shop) => {
          if (shop === shopName(0)) {
            throw new Error('down')
          }
          return { status: 'imported' }
        })
        const result = yield* Effect.promise(() => run(kv, namespace, { report }))
        expect(result.outcomes).toEqual(counts({ imported: 2, invalid: 7, error: 1 }))
        expect(report).toHaveBeenCalledTimes(1)
        const error = report.mock.calls[0]?.[0]
        expect(error).toBeInstanceOf(Error)
        expect(error?.message).toMatch(/8 of 10/)
      }),
    )

    it.effect('counts objects answering invalid toward the signal, but not none or already_present', () =>
      Effect.gen(function* () {
        const answers: Array<ImportLegacyResult['status']> = ['invalid', 'none', 'already_present']
        for (const [index, status] of answers.entries()) {
          const { kv, store } = legacyKv(shops(10))
          const report = vi.fn<(error: Error) => void>()
          // Nine shops answer `status` (deleting their keys, as the object does for invalid and none); one imports.
          const { namespace } = fakeNamespace(store, (shop) => {
            store.delete(keyOf(shop))
            return { status: shop === shopName(9) ? 'imported' : status }
          })
          const result = yield* Effect.promise(() => run(kv, namespace, { report }))
          expect(result.outcomes).toEqual(counts({ imported: 1, [status]: 9 }))
          expect(report).toHaveBeenCalledTimes(index === 0 ? 1 : 0)
        }
      }),
    )

    it.effect('stays quiet below 80%', () =>
      Effect.gen(function* () {
        const bad = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`offline_bad-${i}.example.com`, '[]']))
        const { kv, store } = legacyKv(shops(3), bad)
        const report = vi.fn<(error: Error) => void>()
        const { namespace } = fakeNamespace(store)
        yield* Effect.promise(() => run(kv, namespace, { report }))
        expect(report).not.toHaveBeenCalled()
      }),
    )

    it.effect('stays quiet under 10 attempts', () =>
      Effect.gen(function* () {
        const bad = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`offline_bad-${i}.example.com`, '[]']))
        const { kv, store } = fakeKv(bad)
        const report = vi.fn<(error: Error) => void>()
        const { namespace } = fakeNamespace(store)
        const result = yield* Effect.promise(() => run(kv, namespace, { report }))
        expect(result.outcomes.invalid).toBe(9)
        expect(report).not.toHaveBeenCalled()
      }),
    )

    it.effect('falls back to console.error without a report function', () =>
      Effect.gen(function* () {
        const bad = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`offline_bad-${i}.example.com`, '[]']))
        const { kv, store } = fakeKv(bad)
        const { namespace } = fakeNamespace(store)
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        yield* Effect.promise(() => migrateLegacySessions({ kv, namespace }))
        expect(consoleError).toHaveBeenCalledTimes(1)
        expect(consoleError.mock.calls[0]![0]).toMatch(/10 of 10 shops/)
      }),
    )
  })
})
