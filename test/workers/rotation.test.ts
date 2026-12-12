import { evictDurableObject, introspectWorkflowInstance } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it, onTestFinished } from '@effect/vitest'
import { Effect, Schema } from 'effect'

import type { RotationParams } from '../../src/workflow.js'
import { API_KEY, API_SECRET, deployment } from './fake-shopify.js'
import { HOUR, clock, fake, installShop, newShop, rpc, stubFor, useFreshFake } from './helpers.js'

useFreshFake()

/** The rotation's stored pass state, as far as this test reads it. */
const Pass = Schema.Struct({ attempted: Schema.Finite, completedAt: Schema.optionalKey(Schema.Finite) })

/** Installs shops in the fake Shopify and lists them in the rotation's own registry. */
const fleet = Effect.fnUntraced(function* (count: number) {
  const shops = Array.from({ length: count }, (_, i) => newShop(`rotation-${i}`))
  for (const shop of shops) {
    yield* installShop(shop)
    yield* rpc(() => env.ROTATION_REGISTRY.put(`shop-session:${shop}`, ''))
  }
  return shops
})

const NEW_SECRET = 'test-api-secret-2'

/** Deploys `secret` as the objects' client secret: the shops' objects restart and build their core with it. */
const deploySecret = Effect.fnUntraced(function* (secret: string, shops: ReadonlyArray<string>) {
  deployment.deploy(secret)
  for (const shop of shops) {
    yield* rpc(() => evictDurableObject(stubFor(shop)))
  }
})

async function accessToken(shop: string): Promise<string | undefined> {
  const result = await stubFor(shop).getSession({ shop, caller: 'app' })
  return result.status === 'ok' ? result.session.accessToken : undefined
}

async function clearRegistry(): Promise<void> {
  const { keys } = await env.ROTATION_REGISTRY.list()
  await Promise.all(keys.map((key) => env.ROTATION_REGISTRY.delete(key.name)))
}

describe('rotation workflow (workerd)', () => {
  it.live('runs an api-secret rotation end to end: deploy, staged passes, approvals, stragglers check, revoke', () =>
    Effect.gen(function* () {
      yield* rpc(() => clearRegistry())
      onTestFinished(() => deployment.reset())
      const shops = yield* fleet(3)
      const canaryShop = shops[0]!
      const startedAt = clock.now()
      const id = `api-secret-${crypto.randomUUID()}`
      const instance = yield* rpc(() => introspectWorkflowInstance(env.ROTATE_SECRETS, id))
      onTestFinished(() => instance.dispose())
      yield* rpc(() =>
        instance.modify(async (m) => {
          await m.disableSleeps()
          await m.disableRetryDelays()
          await m.mockEvent({ type: 'approve-after-1', payload: {} })
        }),
      )

      const workflow = yield* rpc(() =>
        env.ROTATE_SECRETS.create({ id, params: { kind: 'api-secret', canaryShop, stages: [1] } }),
      )
      // The operator adds a second secret at Shopify and deploys it after the snapshot of the old credentials.
      const before = yield* rpc(() => instance.waitForStepResult({ name: 'before' }))
      fake.addSecret(NEW_SECRET)
      yield* deploySecret(NEW_SECRET, shops)
      const canary = yield* rpc(() => stubFor(canaryShop).describe({ shop: canaryShop }))
      expect(before).toMatchObject({ credFp: expect.any(String) })
      expect(before).not.toMatchObject({ credFp: canary.credentials.credFp })
      yield* rpc(() => workflow.sendEvent({ type: 'api-secret-deployed', payload: {} }))

      // Every shop is on the new secret before the operator revokes the old one.
      yield* rpc(() => instance.waitForStepResult({ name: 'stragglers' }))
      for (const shop of shops) {
        expect(fake.pinnedTo(fake.lastPair(shop).accessToken), shop).toBe(NEW_SECRET)
      }
      fake.revokeSecret(API_SECRET)
      yield* rpc(() => workflow.sendEvent({ type: 'api-secret-revoked', payload: {} }))
      yield* rpc(() => instance.waitForStatus('complete'))

      expect(yield* rpc(() => instance.getOutput())).toEqual({
        kind: 'api-secret',
        stragglers: { unrolled: [], notRolled: 0, unimportedLegacy: false },
      })
      const pass = yield* Schema.decodeUnknownEffect(Pass)(
        yield* rpc(() => env.ROTATION_REGISTRY.get('shop-sessions:rotation:api-secret:state', 'json')),
      ).pipe(Effect.orDie)
      expect(pass.completedAt).toEqual(expect.any(Number))
      expect(yield* rpc(() => env.ROTATION_REGISTRY.get('shop-sessions:rotation:api-secret:lock'))).toBeNull()
      // The cron's keys are untouched.
      expect(yield* rpc(() => env.ROTATION_REGISTRY.get('shop-sessions:rollover'))).toBeNull()

      // Every shop was actually rolled: refreshed at Shopify, and holding a pair obtained since the start.
      for (const shop of shops) {
        const refreshes = fake.callsFor(shop, 'refresh')
        expect(refreshes.length, shop).toBeGreaterThan(0)
        expect(refreshes.every((call) => call.status === 200)).toBe(true)
        const status = yield* rpc(() => stubFor(shop).describe({ shop }))
        expect(status, shop).toMatchObject({ state: 'ok', source: 'refresh' })
        expect(status.pairObtainedAt, shop).toBeGreaterThan(startedAt)
      }

      // With the old secret revoked, every shop still serves a working token and keeps refreshing.
      for (const shop of shops) {
        const served = yield* rpc(() => accessToken(shop))
        expect(served, shop).toBe(fake.lastPair(shop).accessToken)
        expect(fake.accessTokenWorks(served ?? ''), shop).toBe(true)
      }
      clock.advance(HOUR)
      for (const shop of shops) {
        const refreshed = yield* rpc(() => accessToken(shop))
        expect(fake.callsFor(shop, 'refresh').at(-1), shop).toMatchObject({ status: 200 })
        expect(refreshed, shop).toBe(fake.lastPair(shop).accessToken)
        expect(fake.pinnedTo(refreshed ?? ''), shop).toBe(NEW_SECRET)
      }
    }),
  )

  it.live('fails after its retries when the new secret never reaches these objects, keeping the lock', () =>
    Effect.gen(function* () {
      yield* rpc(() => clearRegistry())
      const [canaryShop] = yield* fleet(1)
      const id = `api-secret-${crypto.randomUUID()}`
      const instance = yield* rpc(() => introspectWorkflowInstance(env.ROTATE_SECRETS, id))
      onTestFinished(() => instance.dispose())
      yield* rpc(() =>
        instance.modify(async (m) => {
          await m.disableSleeps()
          await m.disableRetryDelays()
          await m.mockEvent({ type: 'api-secret-deployed', payload: {} })
        }),
      )
      // The secret is added at Shopify but deployed to another environment: the canary's credentials never change.
      fake.addSecret(NEW_SECRET)

      yield* rpc(() => env.ROTATE_SECRETS.create({ id, params: { kind: 'api-secret', canaryShop: canaryShop! } }))
      yield* rpc(() => instance.waitForStatus('errored'))

      expect((yield* rpc(() => instance.getError())).message).toContain('credentials unchanged since the snapshot')
      // Nothing was rolled.
      expect(fake.callsFor(canaryShop!, 'refresh')).toEqual([])
      expect(yield* rpc(() => env.ROTATION_REGISTRY.get('shop-sessions:rotation:api-secret:lock', 'json'))).toBe(id)
      yield* rpc(() => env.ROTATION_REGISTRY.delete('shop-sessions:rotation:api-secret:lock'))
    }),
  )

  it.live('fails without retrying when the canary is not a live shop, keeping the lock', () =>
    Effect.gen(function* () {
      yield* rpc(() => clearRegistry())
      const canaryShop = newShop('rotation-missing')
      const id = `keyring-${crypto.randomUUID()}`
      const instance = yield* rpc(() => introspectWorkflowInstance(env.ROTATE_SECRETS, id))
      onTestFinished(() => instance.dispose())
      yield* rpc(() =>
        instance.modify(async (m) => {
          await m.disableSleeps()
        }),
      )

      yield* rpc(() =>
        env.ROTATE_SECRETS.create({ id, params: { kind: 'keyring', canaryShop } satisfies RotationParams }),
      )
      yield* rpc(() => instance.waitForStatus('errored'))

      // Workflows reports a NonRetryableError by type; the message ("canary is none") stays in the step's log.
      expect((yield* rpc(() => instance.getError())).message).toContain('NonRetryableError')
      expect(yield* rpc(() => env.ROTATION_REGISTRY.get('shop-sessions:rotation:keyring:lock', 'json'))).toBe(id)
      yield* rpc(() => env.ROTATION_REGISTRY.delete('shop-sessions:rotation:keyring:lock'))
    }),
  )
})

/** A refresh sent to the fake Shopify with the given client secret, as Shopify's JSON answer. */
const refreshWith = (shop: string, refreshToken: string, secret: string) =>
  rpc(() =>
    fake
      .fetch(`https://${shop}/admin/oauth/access_token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: API_KEY,
          client_secret: secret,
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }),
      })
      .then(async (response) => ({ status: response.status, body: await response.json() })),
  )

// What the rotation workflow relies on (DESIGN.md §2), as the fake Shopify models it.
describe('secret rotation at Shopify (fake)', () => {
  it.live('pins tokens to the secret they were first refreshed with; revoking one recovers on the next refresh', () =>
    Effect.gen(function* () {
      const shop = newShop('pinning')
      const installed = fake.exchange(shop)
      // A shop nothing refreshes during the rotation.
      const other = newShop('pinning-other')
      const stale = fake.exchange(other)
      expect(fake.pinnedTo(installed.accessToken)).toBe(API_SECRET)
      fake.addSecret(NEW_SECRET)

      // Both secrets are active. A refresh with the new one pins the new pair to it...
      expect(yield* refreshWith(shop, installed.refreshToken, NEW_SECRET)).toMatchObject({ status: 200 })
      const rolled = fake.lastPair(shop)
      expect(fake.pinnedTo(rolled.accessToken)).toBe(NEW_SECRET)
      // ...and a replay with the other secret returns the same pair, still pinned to the new one.
      expect(yield* refreshWith(shop, installed.refreshToken, API_SECRET)).toMatchObject({
        status: 200,
        body: { access_token: rolled.accessToken, refresh_token: rolled.refreshToken },
      })
      expect(fake.pinnedTo(rolled.accessToken)).toBe(NEW_SECRET)

      // Revoking the old secret kills the access tokens pinned to it, not the refresh tokens issued under it.
      fake.revokeSecret(API_SECRET)
      expect(fake.accessTokenWorks(stale.accessToken)).toBe(false)
      expect(fake.accessTokenWorks(rolled.accessToken)).toBe(true)
      expect(yield* refreshWith(other, stale.refreshToken, API_SECRET)).toMatchObject({
        status: 400,
        body: { error: 'invalid_request' },
      })
      expect(yield* refreshWith(other, stale.refreshToken, NEW_SECRET)).toMatchObject({ status: 200 })
      expect(fake.accessTokenWorks(fake.lastPair(other).accessToken)).toBe(true)
      expect(fake.callsFor(other, 'refresh').map((call) => call.status)).toEqual([400, 200])
    }),
  )
})
