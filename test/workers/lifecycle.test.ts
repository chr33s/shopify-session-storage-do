import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'

import type { ShopSessionsDurableObject } from '../../src/durable-object.js'
import {
  DAY,
  HOUR,
  MINUTE,
  clock,
  exchangeSession,
  fake,
  inspect,
  installShop,
  legacyKeys,
  marker,
  newShop,
  putLegacy,
  rpc,
  stubFor,
  useFreshFake,
} from './helpers.js'
import type { Stub } from './helpers.js'

useFreshFake()

/** Moves the clock to the object's next alarm and runs it. */
async function runNextAlarm(stub: Stub, shop: string): Promise<void> {
  const { nextAlarmAt } = await stub.describe({ shop })
  if (typeof nextAlarmAt !== 'number') {
    throw new Error('no alarm scheduled')
  }
  clock.advance(Math.max(0, nextAlarmAt - clock.now()))
  expect(await runDurableObjectAlarm(stub)).toBe(true)
}

describe('keepalive alarm', () => {
  it.live('refreshes 30 days after the pair was obtained and schedules the next keepalive', () =>
    Effect.gen(function* () {
      const shop = newShop('keepalive')
      const { stub, pair } = yield* installShop(shop)
      const before = yield* rpc(() => stub.describe({ shop }))
      expect(before.nextAlarmAt).toBe(before.pairObtainedAt! + 30 * DAY)

      yield* rpc(() => runNextAlarm(stub, shop))

      expect(fake.callsFor(shop)).toEqual([{ shop, grant: 'refresh', presented: pair.refreshToken, status: 200 }])
      const after = yield* rpc(() => stub.describe({ shop }))
      expect(after).toMatchObject({ state: 'ok', source: 'refresh' })
      expect(after.pairObtainedAt).toBeGreaterThanOrEqual(before.pairObtainedAt! + 30 * DAY)
      expect(after.refreshTokenExpiresAt).toBe(after.pairObtainedAt! + 90 * DAY)
      expect(after.nextAlarmAt).toBe(after.pairObtainedAt! + 30 * DAY)
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'app' }))).toMatchObject({
        status: 'ok',
        session: { accessToken: fake.lastPair(shop).accessToken },
      })
    }),
  )

  it.live('backs off after a failed keepalive and succeeds on the retry', () =>
    Effect.gen(function* () {
      const shop = newShop('keepalive-retry')
      const { stub, pair } = yield* installShop(shop)
      fake.script(shop, { status: 503, json: { errors: 'unavailable' } })

      yield* rpc(() => runNextAlarm(stub, shop))
      const failing = yield* rpc(() => stub.describe({ shop }))
      expect(failing).toMatchObject({ state: 'failing', failures: { count: 1, kind: 'transient', code: 'http_503' } })
      // The alarm floor (now + 1 min) is computed a moment after retryAt, so it can land a few ms later.
      expect(failing.nextAlarmAt! - failing.failures!.retryAt).toBeGreaterThanOrEqual(0)
      expect(failing.nextAlarmAt! - failing.failures!.retryAt).toBeLessThan(1000)
      expect(failing.failures!.retryAt - failing.failures!.since).toBe(MINUTE)

      yield* rpc(() => runNextAlarm(stub, shop))
      expect(fake.callsFor(shop).map((call) => [call.presented, call.status])).toEqual([
        [pair.refreshToken, 503],
        [pair.refreshToken, 200],
      ])
      const recovered = yield* rpc(() => stub.describe({ shop }))
      expect(recovered).toMatchObject({ state: 'ok', source: 'refresh' })
      expect(recovered.failures).toBeUndefined()
    }),
  )
})

describe('legacy tokens', () => {
  it.live('imports a legacy token on first load, serves it, then migrates it from the alarm', () =>
    Effect.gen(function* () {
      const shop = newShop('legacy')
      const legacy = fake.legacyToken(shop)
      yield* putLegacy(shop, { scope: 'read_products', accessToken: legacy })
      const stub = stubFor(shop)

      const loaded = yield* rpc(() => stub.getSession({ shop, caller: 'library' }))
      expect(loaded).toMatchObject({ status: 'ok', session: { shop, scope: 'read_products', accessToken: legacy } })
      expect(loaded.status === 'ok' && 'expires' in loaded.session).toBe(false)
      // The KV copy stays until the token is migrated.
      expect(yield* legacyKeys(shop)).toEqual([`offline_${shop}`, `shop:${shop}`])
      const imported = yield* rpc(() => stub.describe({ shop }))
      expect(imported).toMatchObject({ exists: true, state: 'legacy', source: 'import' })
      expect(imported.nextAlarmAt).toBe(imported.pairObtainedAt! + 5 * MINUTE)
      expect(yield* marker(shop)).toMatchObject({ value: '', metadata: { since: imported.pairObtainedAt } })

      yield* rpc(() => runNextAlarm(stub, shop))

      expect(fake.callsFor(shop)).toEqual([{ shop, grant: 'migrate', presented: legacy, status: 200 }])
      const migrated = fake.lastPair(shop)
      const status = yield* rpc(() => stub.describe({ shop }))
      expect(status).toMatchObject({ state: 'ok', source: 'migrate' })
      expect(yield* legacyKeys(shop)).toEqual([])
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'library' }))).toMatchObject({
        status: 'ok',
        session: { accessToken: migrated.accessToken, expires: status.pairObtainedAt! + HOUR },
      })
    }),
  )

  it.live('finishes a migration whose response was lost by replaying the identical request', () =>
    Effect.gen(function* () {
      const shop = newShop('legacy-replay')
      const legacy = fake.legacyToken(shop)
      yield* putLegacy(shop, { scope: 'read_products', accessToken: legacy })
      const stub = stubFor(shop)
      expect(yield* rpc(() => stub.importLegacy({ shop }))).toEqual({ status: 'imported' })

      // Shopify migrates the token (retiring it) but the answer never arrives.
      fake.script(shop, { status: 502, text: '<html>Bad gateway</html>', processed: true })
      yield* rpc(() => runNextAlarm(stub, shop))
      const issued = fake.lastPair(shop)
      expect(fake.isLive(issued.refreshToken)).toBe(true)

      // The legacy token may already be dead, so it isn't served while the outcome is unknown.
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'library' }))).toMatchObject({
        status: 'tokenless',
        reason: 'legacy_unusable',
      })
      expect((yield* rpc(() => stub.describe({ shop }))).failures).toMatchObject({ code: 'http_502', ambiguous: true })

      yield* rpc(() => runNextAlarm(stub, shop))

      expect(fake.callsFor(shop).map((call) => [call.grant, call.presented, call.status])).toEqual([
        ['migrate', legacy, 502],
        ['migrate', legacy, 200],
      ])
      expect(fake.pairsFor(shop)).toEqual([issued])
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'library' }))).toMatchObject({
        status: 'ok',
        session: { accessToken: issued.accessToken },
      })
      expect(yield* legacyKeys(shop)).toEqual([])
    }),
  )

  it.live('imports an expiring legacy session from the KV binding and deletes the KV copy', () =>
    Effect.gen(function* () {
      const shop = newShop('import')
      const pair = fake.exchange(shop)
      const now = clock.now()
      yield* putLegacy(shop, {
        scope: pair.scope,
        accessToken: pair.accessToken,
        expires: now + HOUR,
        refreshToken: pair.refreshToken,
        refreshTokenExpires: now + 90 * DAY,
      })
      const stub = stubFor(shop)

      expect(yield* rpc(() => stub.importLegacy({ shop }))).toEqual({ status: 'imported' })
      expect(yield* legacyKeys(shop)).toEqual([])
      expect(yield* rpc(() => stub.importLegacy({ shop }))).toEqual({ status: 'already_present' })
      expect(yield* rpc(() => stub.describe({ shop }))).toMatchObject({
        state: 'ok',
        source: 'import',
        accessTokenExpiresAt: now + HOUR,
      })
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'library' }))).toMatchObject({
        status: 'ok',
        session: { accessToken: pair.accessToken, expires: now + HOUR },
      })

      // The imported refresh token carries the chain on.
      clock.advance(HOUR)
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'library' }))).toMatchObject({
        status: 'ok',
        session: { accessToken: fake.lastPair(shop).accessToken },
      })
      expect(fake.callsFor(shop)).toEqual([{ shop, grant: 'refresh', presented: pair.refreshToken, status: 200 }])
    }),
  )

  it.live('deletes a legacy value that is not JSON', () =>
    Effect.gen(function* () {
      const shop = newShop('import-invalid')
      yield* rpc(() => env.LEGACY.put(`offline_${shop}`, '{not json'))
      yield* rpc(() => env.LEGACY.put(`shop:${shop}`, JSON.stringify([`offline_${shop}`])))

      expect(yield* rpc(() => stubFor(shop).importLegacy({ shop }))).toEqual({ status: 'invalid' })
      expect(yield* legacyKeys(shop)).toEqual([])
      expect(yield* rpc(() => stubFor(shop).getSession({ shop, caller: 'library' }))).toEqual({ status: 'none' })
    }),
  )

  it.live('lets a library exchange win over a concurrent legacy import, in either order', () =>
    Effect.gen(function* () {
      const shop = newShop('import-race')
      yield* putLegacy(shop, { scope: 'read_products', accessToken: fake.legacyToken(shop) })
      const pair = fake.exchange(shop)

      const [imported, stored] = yield* rpc(() =>
        Promise.all([
          stubFor(shop).importLegacy({ shop }),
          stubFor(shop).putSession({ shop, session: exchangeSession(shop, pair) }),
        ]),
      )
      expect(['imported', 'already_present', 'none']).toContain(imported.status)
      expect(stored).toEqual({ status: 'stored' })

      const stub = stubFor(shop)
      expect(yield* rpc(() => stub.describe({ shop }))).toMatchObject({ state: 'ok', source: 'exchange' })
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'library' }))).toMatchObject({
        status: 'ok',
        session: { accessToken: pair.accessToken },
      })
      // The leftover KV copy goes with the next import attempt (or alarm) now the record isn't legacy.
      expect(yield* rpc(() => stub.importLegacy({ shop }))).toEqual({ status: 'already_present' })
      expect(yield* legacyKeys(shop)).toEqual([])
    }),
  )
})

describe('destroy', () => {
  it.live('deletes the record, the alarm, the registry marker and leftover legacy keys', () =>
    Effect.gen(function* () {
      const shop = newShop('destroy')
      const { stub } = yield* installShop(shop)
      yield* putLegacy(shop, { accessToken: 'shpat_leftover' })
      expect((yield* rpc(() => stub.describe({ shop }))).nextAlarmAt).toEqual(expect.any(Number))
      expect(yield* marker(shop)).toMatchObject({ value: '' })

      expect(yield* rpc(() => stub.destroy({ shop }))).toEqual({ status: 'deleted' })

      expect(yield* inspect(stub)).toEqual({ keys: [], alarm: null })
      expect(yield* marker(shop)).toMatchObject({ value: null })
      expect(yield* legacyKeys(shop)).toEqual([])
      expect(yield* rpc(() => stub.getSession({ shop, caller: 'library' }))).toEqual({ status: 'none' })
      expect(fake.calls).toEqual([])
    }),
  )

  it.live('needs its explicit deleteAlarm() at this compatibility date', () =>
    Effect.gen(function* () {
      const alarm = yield* rpc(() =>
        runInDurableObject(stubFor(newShop('platform')), async (_: ShopSessionsDurableObject, state) => {
          await state.storage.put('probe', 1)
          await state.storage.setAlarm(Date.now() + DAY)
          await state.storage.deleteAll()
          const left = await state.storage.getAlarm()
          await state.storage.deleteAlarm()
          return left
        }),
      )
      // deleteAll() removes the alarm only from compatibility date 2026-02-24.
      if (env.TEST_COMPATIBILITY_DATE < '2026-02-24') {
        expect(alarm).not.toBeNull()
      } else {
        expect(alarm).toBeNull()
      }
    }),
  )
})

describe('registry marker', () => {
  it.live('is written on creation, restored by the alarm, kept for a reinstall and deleted by destroy', () =>
    Effect.gen(function* () {
      const shop = newShop('registry')
      const { stub } = yield* installShop(shop)
      const created = yield* rpc(() => stub.describe({ shop }))
      expect(yield* marker(shop)).toMatchObject({ value: '', metadata: { since: created.pairObtainedAt } })

      yield* rpc(() => env.REGISTRY.delete(`shop-session:${shop}`))
      yield* rpc(() => runNextAlarm(stub, shop))
      const refreshed = yield* rpc(() => stub.describe({ shop }))
      expect(yield* marker(shop)).toMatchObject({ value: '', metadata: { since: refreshed.pairObtainedAt } })

      // An uninstall from before the current pair was obtained (the shop reinstalled since) changes nothing.
      const staleUninstall = refreshed.pairObtainedAt! - 5 * MINUTE
      expect(yield* rpc(() => stub.destroy({ shop, uninstalledAt: staleUninstall }))).toEqual({
        status: 'kept_newer_install',
      })
      expect(yield* marker(shop)).toMatchObject({ value: '' })
      expect(yield* rpc(() => stub.describe({ shop }))).toMatchObject({ exists: true })

      expect(yield* rpc(() => stub.destroy({ shop, uninstalledAt: clock.now() }))).toEqual({ status: 'deleted' })
      expect(yield* marker(shop)).toMatchObject({ value: null })
    }),
  )
})
