import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber } from 'effect'

import { CRED_FP, DAY, HOUR, MIN, SHOP, fp, makeHarness, success, thrown } from './fakes.js'
import type { FakeKV, Harness } from './fakes.js'

const OFFLINE = `offline_${SHOP}`
const LIST = `shop:${SHOP}`

function legacyValue(fields: Array<[string, unknown]>): Array<[string, unknown]> {
  return [['id', OFFLINE], ['shop', SHOP], ['state', ''], ['isOnline', false], ...fields]
}

function putLegacy(h: Harness, fields: Array<[string, unknown]>) {
  h.legacyKv!.setJson(OFFLINE, legacyValue(fields))
  h.legacyKv!.setJson(LIST, [OFFLINE, OFFLINE])
}

const importLegacy = (h: Harness) => h.core.importLegacy({ shop: SHOP })

/** Everything a deleted shop must not leave behind. */
function leftovers(h: Harness) {
  return {
    record: h.store.record !== undefined,
    legacyKeys: [...(h.legacyKv?.data.keys() ?? [])],
    marker: h.marker() !== undefined,
    alarm: h.alarm.at,
  }
}

const NOTHING_LEFT = { record: false, legacyKeys: [], marker: false, alarm: null }

/** A promise the test opens later, for the KV fake's hooks (KV is a Promise port). */
class Gate {
  open: () => void = () => undefined
  readonly promise = new Promise<void>((resolve) => {
    this.open = () => resolve()
  })
}

/**
 * Holds the next get on `kv` with its response in flight: `reached` completes once the get is waiting, and `release`
 * lets it answer. Later gets are not held.
 */
function holdNextGet(kv: FakeKV) {
  const reached = Deferred.makeUnsafe<void>()
  const gate = new Gate()
  kv.holdGet = () => {
    kv.holdGet = undefined
    Deferred.doneUnsafe(reached, Exit.void)
    return gate.promise
  }
  return { reached: Deferred.await(reached), release: gate.open }
}

/** The message of what an effect failed or died with. */
const messageOf = (error: unknown): string | undefined => (error instanceof Error ? error.message : undefined)

describe('importLegacy', () => {
  it.effect('answers none without legacy KV', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      expect(yield* importLegacy(h)).toEqual({ status: 'none' })
    }),
  )

  it.effect('imports a legacy token and keeps the KV copy until migration', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      putLegacy(h, [
        ['scope', 'read_products'],
        ['accessToken', 'legacy-kv'],
      ])
      expect(yield* importLegacy(h)).toEqual({ status: 'imported' })
      const record = h.store.record!
      expect(record).toEqual({
        v: 1,
        shop: SHOP,
        scope: 'read_products',
        token: record.token,
        tokenFp: yield* fp('legacy-kv'),
        source: 'import',
        pairObtainedAt: h.clock.now(),
      })
      expect(h.keyring.peek(record.token)).toEqual({ aad: `${SHOP}|token`, plaintext: 'legacy-kv' })
      expect(h.legacyKv!.data.has(OFFLINE)).toBe(true)
      expect(h.marker()).toEqual({ value: '', metadata: { since: h.clock.now() } })
      expect(h.alarm.at).toBe(h.clock.now() + DAY)
    }),
  )

  it.effect('imports an expiring pair and deletes both KV keys', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      const expires = h.clock.now() + 20 * MIN
      putLegacy(h, [
        ['accesstoken', 'kv-access'],
        ['EXPIRES', expires],
        ['refreshToken', 'kv-refresh'],
        ['refreshTokenExpires', h.clock.now() + 80 * DAY],
      ])
      expect(yield* importLegacy(h)).toEqual({ status: 'imported' })
      expect(h.store.record).toMatchObject({
        expires,
        refreshExpires: h.clock.now() + 80 * DAY,
        source: 'import',
        chainOriginExpires: expires,
        refreshFp: yield* fp('kv-refresh'),
      })
      expect(h.stored()).toMatchObject({ token: 'kv-access', refresh: 'kv-refresh' })
      expect(h.legacyKv!.data.size).toBe(0)
      expect(h.alarm.at).toBe(h.clock.now() + 30 * DAY)
    }),
  )

  it.effect('imports a blanked session with a live refresh token as tokenInvalid, and refreshes it on use', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      putLegacy(h, [
        ['expires', h.clock.now() - HOUR],
        ['refreshToken', 'kv-refresh'],
        ['refreshTokenExpires', h.clock.now() + 10 * DAY],
      ])
      expect(yield* importLegacy(h)).toEqual({ status: 'imported' })
      expect(h.store.record).toMatchObject({ tokenInvalid: true })
      expect(h.store.record).not.toHaveProperty('token')
      h.tokens.onRefresh(success(h.clock, { access: 'access-2' }))
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: 'access-2' } })
      expect(h.tokens.calls).toEqual([{ kind: 'refresh', shop: SHOP, token: 'kv-refresh' }])
    }),
  )

  it.effect('answers none and deletes the keys when nothing is usable', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      putLegacy(h, [
        ['accessToken', 'kv-access'],
        ['expires', h.clock.now() - HOUR],
      ])
      expect(yield* importLegacy(h)).toEqual({ status: 'none' })
      expect(h.store.record).toBeUndefined()
      expect(h.legacyKv!.data.size).toBe(0)
    }),
  )

  it.effect('answers invalid and deletes the keys for unparseable values and shop mismatches', () =>
    Effect.gen(function* () {
      for (const write of [
        (h: Harness) => h.legacyKv!.data.set(OFFLINE, { value: '{not json' }),
        (h: Harness) => h.legacyKv!.setJson(OFFLINE, { accessToken: 'x' }),
        (h: Harness) =>
          h.legacyKv!.setJson(OFFLINE, [
            ['shop', 'other.myshopify.com'],
            ['accessToken', 'x'],
          ]),
      ]) {
        const h = yield* makeHarness({ legacy: true })
        write(h)
        h.legacyKv!.setJson(LIST, [OFFLINE])
        expect(yield* importLegacy(h)).toEqual({ status: 'invalid' })
        expect(h.store.record).toBeUndefined()
        expect(h.legacyKv!.data.size).toBe(0)
        expect(JSON.stringify(h.logs)).not.toContain('"x"')
      }
    }),
  )

  it.effect('answers none when KV has no session', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      expect(yield* importLegacy(h)).toEqual({ status: 'none' })
      expect(h.legacyKv!.ops.filter((op) => op.op === 'delete')).toEqual([])
    }),
  )

  it.effect('throws on KV infrastructure errors', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      h.legacyKv!.failNext = { op: 'get', error: new Error('kv down') }
      expect(messageOf(yield* thrown(importLegacy(h)))).toContain('kv down')
    }),
  )

  it.effect('runs concurrent imports as one', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      putLegacy(h, [['accessToken', 'legacy-kv']])
      const results = yield* Effect.all([importLegacy(h), importLegacy(h), h.get()], { concurrency: 'unbounded' })
      expect(results[0]).toEqual({ status: 'imported' })
      expect(results[1]).toEqual({ status: 'imported' })
      expect(results[2]).toMatchObject({ status: 'ok', session: { accessToken: 'legacy-kv' } })
      expect(h.legacyKv!.ops.filter((op) => op.op === 'get')).toHaveLength(1)
      expect(h.marker()).toEqual({ value: '', metadata: { since: h.clock.now() } })
      // A later call is a new run.
      expect(yield* importLegacy(h)).toEqual({ status: 'already_present' })
    }),
  )

  it.effect('answers already_present, keeping the KV copy of a legacy record and deleting it otherwise', () =>
    Effect.gen(function* () {
      const legacy = yield* makeHarness({ legacy: true })
      yield* legacy.seedLegacy()
      putLegacy(legacy, [['accessToken', 'legacy-1']])
      expect(yield* importLegacy(legacy)).toEqual({ status: 'already_present' })
      expect(legacy.legacyKv!.data.size).toBe(2)

      const expiring = yield* makeHarness({ legacy: true })
      const seeded = yield* expiring.seed()
      putLegacy(expiring, [['accessToken', 'legacy-1']])
      expect(yield* importLegacy(expiring)).toEqual({ status: 'already_present' })
      expect(expiring.legacyKv!.data.size).toBe(0)
      expect(expiring.store.record).toEqual(seeded)
    }),
  )

  it.effect('answers none when a destroy lands during the KV read', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      putLegacy(h, [['accessToken', 'legacy-kv']])
      const get = holdNextGet(h.legacyKv!)
      const pending = yield* Effect.forkChild(importLegacy(h))
      yield* get.reached
      expect(yield* h.core.destroy({ shop: SHOP })).toEqual({ status: 'deleted' })
      get.release()
      expect(yield* Fiber.join(pending)).toEqual({ status: 'none' })
      expect(h.store.record).toBeUndefined()
    }),
  )

  it.effect('answers none when the quarantine GC lands during the KV read', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      yield* h.seedLegacy({
        needsReauth: { since: h.clock.now() - 90 * DAY, reason: 'legacy_rejected', credFp: CRED_FP },
      })
      putLegacy(h, [['accessToken', 'legacy-1']])
      const get = holdNextGet(h.legacyKv!)
      const pending = yield* Effect.forkChild(importLegacy(h))
      yield* get.reached
      h.alarm.at = h.clock.now()
      yield* h.core.alarm
      expect(h.store.record).toBeUndefined()
      // The wipe moved `version`, so the value read before it is not imported again.
      get.release()
      expect(yield* Fiber.join(pending)).toEqual({ status: 'none' })
      expect(leftovers(h)).toEqual(NOTHING_LEFT)
    }),
  )

  it.effect('answers already_present for a rejected legacy token and deletes its KV copy', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      const seeded = yield* h.seedLegacy({
        needsReauth: { since: h.clock.now(), reason: 'legacy_rejected', credFp: CRED_FP },
      })
      putLegacy(h, [['accessToken', 'legacy-1']])
      expect(yield* importLegacy(h)).toEqual({ status: 'already_present' })
      expect(h.legacyKv!.data.size).toBe(0)
      // The record keeps the sealed token for a retry after a credential fix.
      expect(h.store.record).toEqual(seeded)
    }),
  )

  it.effect('imports a session with a refresh token but no expiry as an expiring pair due for a refresh', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      putLegacy(h, [
        ['accessToken', 'kv-access'],
        ['refreshToken', 'kv-refresh'],
        ['refreshTokenExpires', h.clock.now() + 10 * DAY],
      ])
      expect(yield* importLegacy(h)).toEqual({ status: 'imported' })
      expect(h.stored()).toMatchObject({ token: 'kv-access', refresh: 'kv-refresh' })
      expect(h.store.record).toMatchObject({ expires: h.clock.now(), source: 'import' })
      expect(h.legacyKv!.data.size).toBe(0)
    }),
  )

  it.effect('answers already_present when an exchange lands during the KV read', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      putLegacy(h, [['accessToken', 'legacy-kv']])
      const get = holdNextGet(h.legacyKv!)
      const pending = yield* Effect.forkChild(importLegacy(h))
      yield* get.reached
      yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, accessToken: 'x-access', refreshToken: 'x-refresh', expires: h.clock.now() + HOUR },
      })
      get.release()
      expect(yield* Fiber.join(pending)).toEqual({ status: 'already_present' })
      expect(h.stored().token).toBe('x-access')
      expect(h.legacyKv!.data.size).toBe(0)
    }),
  )
})

describe('destroy', () => {
  it.effect('deletes the record, alarm, marker and legacy keys', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      yield* h.core.putSession({
        shop: SHOP,
        session: { shop: SHOP, accessToken: 'x', refreshToken: 'y', expires: h.clock.now() + HOUR },
      })
      h.legacyKv!.setJson(OFFLINE, [])
      h.legacyKv!.setJson(LIST, [])
      expect(h.marker()).toBeDefined()
      // Before compatibility date 2026-02-24, deleting all storage leaves the alarm set.
      h.store.deleteAllKeepsAlarm = true
      expect(yield* h.core.destroy({ shop: SHOP, uninstalledAt: h.clock.now() })).toEqual({ status: 'deleted' })
      expect(h.store.record).toBeUndefined()
      expect(h.alarm.at).toBeNull()
      expect(h.marker()).toBeUndefined()
      expect(h.legacyKv!.data.size).toBe(0)
    }),
  )

  it.effect('keeps a pair obtained more than 60 s after the uninstall', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const seeded = yield* h.seed()
      yield* Effect.promise(() => h.registry.put(`shop-session:${SHOP}`, '', { metadata: { since: 1 } }))
      expect(yield* h.core.destroy({ shop: SHOP, uninstalledAt: h.clock.now() - 61_000 })).toEqual({
        status: 'kept_newer_install',
      })
      expect(h.store.record).toEqual(seeded)
      expect(h.marker()).toBeDefined()
      expect(yield* h.core.destroy({ shop: SHOP, uninstalledAt: h.clock.now() - 60_000 })).toEqual({
        status: 'deleted',
      })
    }),
  )

  it.effect('keeps a reinstall that lands between the KV deletes and the critical section', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      const uninstalledAt = h.clock.now()
      yield* h.seed({ pairObtainedAt: uninstalledAt - DAY })
      yield* Effect.promise(() => h.registry.put(`shop-session:${SHOP}`, '', { metadata: { since: 1 } }))
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      const realDelete = h.legacyKv!.delete.bind(h.legacyKv!)
      let raced = false
      h.legacyKv!.delete = async (key: string) => {
        await realDelete(key)
        if (raced) {
          return
        }
        raced = true
        h.clock.advance(5 * MIN)
        await run(
          h.core.putSession({
            shop: SHOP,
            session: {
              shop: SHOP,
              accessToken: 'reinstall',
              refreshToken: 'reinstall-r',
              expires: h.clock.now() + HOUR,
            },
          }),
        )
      }
      expect(yield* h.core.destroy({ shop: SHOP, uninstalledAt })).toEqual({ status: 'kept_newer_install' })
      expect(h.stored().token).toBe('reinstall')
      // The marker goes with the KV keys up front (so a failed delete can be retried while the record exists), and
      // is written back for the record that was kept.
      expect(h.marker()).toEqual({ value: '', metadata: { since: h.store.record?.pairObtainedAt } })
      expect(h.store.deleteAlls).toBe(0)
    }),
  )

  describe('after an import that followed the uninstall', () => {
    it.effect('deletes a legacy token imported by the backfill (an import proves no reinstall)', () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ legacy: true })
        putLegacy(h, [['accessToken', 'legacy-kv']])
        const uninstalledAt = h.clock.now()
        h.clock.advance(5 * MIN)
        expect(yield* importLegacy(h)).toEqual({ status: 'imported' })
        h.clock.advance(5 * MIN)
        expect(yield* h.core.destroy({ shop: SHOP, uninstalledAt })).toEqual({ status: 'deleted' })
        expect(leftovers(h)).toEqual(NOTHING_LEFT)
      }),
    )

    it.effect('deletes an expiring pair imported by a straggling load', () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ legacy: true })
        const uninstalledAt = h.clock.now()
        putLegacy(h, [
          ['accessToken', 'kv-access'],
          ['expires', uninstalledAt + 40 * MIN],
          ['refreshToken', 'kv-refresh'],
          ['refreshTokenExpires', uninstalledAt + 80 * DAY],
        ])
        h.clock.advance(3 * MIN)
        expect(yield* h.get()).toMatchObject({ status: 'ok' })
        h.clock.advance(5 * MIN)
        expect(yield* h.core.destroy({ shop: SHOP, uninstalledAt })).toEqual({ status: 'deleted' })
        expect(leftovers(h)).toEqual(NOTHING_LEFT)
      }),
    )

    it.effect('still keeps a reinstall exchanged after the import', () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ legacy: true })
        putLegacy(h, [['accessToken', 'legacy-kv']])
        const uninstalledAt = h.clock.now()
        h.clock.advance(5 * MIN)
        yield* importLegacy(h)
        h.clock.advance(2 * MIN)
        yield* h.core.putSession({
          shop: SHOP,
          session: { shop: SHOP, accessToken: 'new', refreshToken: 'new-r', expires: h.clock.now() + HOUR },
        })
        h.clock.advance(3 * MIN)
        expect(yield* h.core.destroy({ shop: SHOP, uninstalledAt })).toEqual({ status: 'kept_newer_install' })
        expect(h.stored().token).toBe('new')
        expect(h.marker()).toBeDefined()
      }),
    )

    it.effect(
      'deletes an import that read KV before the destroy and lands between its KV deletes and its critical section',
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness({ legacy: true })
          const uninstalledAt = h.clock.now()
          putLegacy(h, [['accessToken', 'legacy-kv']])
          h.clock.advance(90_000)
          // A late webhook's lazy import has read the KV copy; the uninstall webhook starts meanwhile.
          const read = holdNextGet(h.legacyKv!)
          const importing = yield* Effect.forkChild(importLegacy(h))
          yield* read.reached
          const run = Effect.runPromiseWith(yield* Effect.context<never>())
          const realDelete = h.legacyKv!.delete.bind(h.legacyKv!)
          let raced = false
          h.legacyKv!.delete = async (key: string) => {
            await realDelete(key)
            if (raced) {
              return
            }
            raced = true
            read.release()
            expect(await run(Fiber.join(importing))).toEqual({ status: 'imported' })
          }
          expect(yield* h.core.destroy({ shop: SHOP, uninstalledAt })).toEqual({ status: 'deleted' })
          expect(leftovers(h)).toEqual(NOTHING_LEFT)
        }),
    )
  })

  it.effect('leaves no marker when it lands while a putSession writes the marker of the record it created', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      const realPut = h.registry.put.bind(h.registry)
      let raced = false
      h.registry.put = async (key: string, value: string, options?: { metadata?: unknown }) => {
        if (!raced) {
          raced = true
          // deleteShop without uninstalledAt runs while the marker write is in flight, which then lands.
          expect(await run(h.core.destroy({ shop: SHOP }))).toEqual({ status: 'deleted' })
        }
        await realPut(key, value, options)
      }
      expect(
        yield* h.core.putSession({
          shop: SHOP,
          session: { shop: SHOP, accessToken: 'x', refreshToken: 'y', expires: h.clock.now() + HOUR },
        }),
      ).toEqual({ status: 'stored' })
      expect(leftovers(h)).toEqual({ ...NOTHING_LEFT, legacyKeys: [] })
    }),
  )

  it.effect('cleans up even without a record', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      h.legacyKv!.setJson(OFFLINE, [['accessToken', 'stale']])
      h.alarm.at = h.clock.now() + DAY
      expect(yield* h.core.destroy({ shop: SHOP })).toEqual({ status: 'deleted' })
      expect(h.legacyKv!.data.size).toBe(0)
      expect(h.alarm.at).toBeNull()
    }),
  )

  it.effect('throws, keeping the record, when the legacy keys cannot be deleted', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacy: true })
      const seeded = yield* h.seed()
      h.legacyKv!.failNext = { op: 'delete', error: new Error('kv down') }
      expect(messageOf(yield* thrown(h.core.destroy({ shop: SHOP })))).toContain('kv down')
      expect(h.store.record).toEqual(seeded)
    }),
  )
})

describe('describe', () => {
  it.effect('describes a missing, healthy, failing and unreadable record without secrets', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      // The live configuration comes with every answer, a record or not (spec.secret-rotation.md, P3).
      const live = { keyring: { kids: ['kid-a'] }, credentials: { credFp: CRED_FP } }
      expect(yield* h.core.describe({ shop: SHOP })).toEqual({
        shop: SHOP,
        exists: false,
        state: 'none',
        nextAlarmAt: null,
        ...live,
      })
      yield* h.seed({ scope: 's', alternates: ['alt-1'] })
      h.alarm.at = h.clock.now() + DAY
      const status = yield* h.core.describe({ shop: SHOP })
      expect(status).toMatchObject({
        exists: true,
        state: 'ok',
        scope: 's',
        alternates: 1,
        kids: ['kid-a'],
        nextAlarmAt: h.clock.now() + DAY,
        ...live,
      })
      h.store.record = {
        ...h.store.record!,
        failures: {
          count: 2,
          kind: 'transient',
          code: 'timeout',
          since: 1,
          retryAt: 2,
          ambiguousSince: 1,
          credFp: CRED_FP,
        },
      }
      expect((yield* h.core.describe({ shop: SHOP })).failures).toEqual({
        count: 2,
        kind: 'transient',
        code: 'timeout',
        since: 1,
        retryAt: 2,
        ambiguous: true,
      })
      h.keyring.unknownKids.add('kid-a')
      const unreadable = yield* h.core.describe({ shop: SHOP })
      expect(unreadable.state).toBe('unreadable')
      expect(unreadable).toMatchObject(live)
      // credFp is a truncated hash of a high-entropy secret, so it is shown; tokens never are.
      const text = JSON.stringify([status, unreadable])
      for (const secret of ['access-1', 'refresh-1', 'alt-1']) {
        expect(text).not.toContain(secret)
      }
    }),
  )

  it.effect('rejects another shop', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness()
      expect(yield* thrown(h.core.describe({ shop: 'other.myshopify.com' }))).toBeInstanceOf(TypeError)
      expect(yield* thrown(h.core.destroy({ shop: 'other.myshopify.com' }))).toBeInstanceOf(TypeError)
      expect(yield* thrown(h.core.importLegacy({ shop: 'other.myshopify.com' }))).toBeInstanceOf(TypeError)
      expect(yield* thrown(h.core.getSession({ shop: 'other.myshopify.com', caller: 'app' }))).toBeInstanceOf(TypeError)
    }),
  )
})
