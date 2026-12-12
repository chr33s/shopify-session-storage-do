import { describe, expect, it } from '@effect/vitest'
import { Effect, Option } from 'effect'

import { DEFAULT_ROLLOVER_REQUEST_KEY, DEFAULT_ROLLOVER_STATE_KEY } from '../../src/rollover.js'
import { rotationKeys, runRotation } from '../../src/rotation.js'
import type { RotationDeps, RotationParams, RotationStep, RotationStepConfig } from '../../src/rotation.js'
import type { RolloverResult, ShopSessionStatus } from '../../src/types.js'
import { FakeKV } from './core/fakes.js'

import { rejection, rejects } from './support/effect.js'

const CANARY = 'canary.myshopify.com'
const PREFIX = 'shop-session:'
const INSTANCE = 'rotation-1'

class Fatal extends Error {
  override name = 'NonRetryableError'
}

type Shop = { state: ShopSessionStatus['state']; kids: Array<string>; credFp?: string; obtainedAt?: number }
type Answer = (shop: string, fleet: Fleet) => RolloverResult | undefined

/** Shops behind fake Durable Objects. `live` is the deployed configuration every object reports. */
class Fleet {
  live = { kids: ['k1'], credFp: 'fp-old' }
  shops = new Map<string, Shop>()
  rollovers: Array<string> = []
  /** Overrides the default answer for a shop; undefined falls through to it. */
  answer: Answer | undefined

  constructor(shops: Record<string, Shop>) {
    for (const [shop, value] of Object.entries(shops)) {
      this.shops.set(shop, { ...value })
    }
  }

  readonly namespace = {
    idFromName: (name: string) => ({ name }),
    get: (id: never) => {
      const { name } = id as { name: string }
      return {
        describe: async ({ shop }: { shop: string }): Promise<ShopSessionStatus> => {
          expect(shop).toBe(name)
          const s = this.shops.get(shop)
          const live = { keyring: { kids: [...this.live.kids] }, credentials: { credFp: this.live.credFp } }
          if (!s) {
            return { shop, exists: false, state: 'none', nextAlarmAt: null, ...live }
          }
          return {
            shop,
            exists: true,
            state: s.state,
            kids: [...s.kids],
            ...(s.obtainedAt !== undefined && { pairObtainedAt: s.obtainedAt }),
            nextAlarmAt: null,
            ...live,
          }
        },
        rollover: async ({ shop }: { shop: string; obtainedBefore: number }): Promise<RolloverResult> => {
          expect(shop).toBe(name)
          this.rollovers.push(shop)
          const custom = this.answer?.(shop, this)
          if (custom) {
            return custom
          }
          const s = this.shops.get(shop)
          if (!s) {
            return { status: 'none' }
          }
          if (s.state === 'legacy') {
            return { status: 'skipped', reason: 'migration_off' }
          }
          if (s.state === 'needs_reauth') {
            return { status: 'needs_reauth', since: 1, reason: 'refresh_rejected' }
          }
          if (s.state === 'unreadable') {
            return { status: 'skipped', reason: 'unreadable' }
          }
          const current = s.kids.every((k) => k === this.live.kids[0]) && s.credFp === this.live.credFp
          Object.assign(s, { state: 'ok', kids: [this.live.kids[0]], credFp: this.live.credFp, obtainedAt: Date.now() })
          return current ? { status: 'current' } : { status: 'rolled', source: 'refresh' }
        },
      }
    },
  }
}

/** A Workflows step: retries per config, fatal errors skip retries, and events/sleeps run scripted hooks. */
class FakeStep implements RotationStep {
  log: Array<string> = []
  /** Event types the operator sends; any other wait times out. */
  sent = new Set<string>()
  hooks = new Map<string, () => void | Promise<void>>()

  async do<T>(name: string, config: RotationStepConfig, callback: () => Promise<T>): Promise<T> {
    this.log.push(`do ${name}`)
    for (let attempt = 1; ; attempt++) {
      try {
        const value = await callback()
        // Step outputs are persisted as JSON (not structured clones): the round trip is the point.
        // oxlint-disable-next-line unicorn/prefer-structured-clone, typescript/no-unsafe-type-assertion
        return (value === undefined ? value : JSON.parse(JSON.stringify(value))) as T
      } catch (error) {
        // oxlint-disable-next-line @nkzw/no-instanceof -- the fake Workflow tells its fatal error class apart
        if (error instanceof Fatal || attempt > (config.retries?.limit ?? 0)) {
          throw error
        }
      }
    }
  }

  async sleep(name: string, duration: string): Promise<void> {
    this.log.push(`sleep ${name} ${duration}`)
    await this.hooks.get(name)?.()
  }

  // The rotation never reads the event, only that it arrived (see RotationStep).
  // oxlint-disable-next-line quality/no-unknown-returns
  async waitForEvent(name: string, options: { type: string; timeout: string }): Promise<unknown> {
    this.log.push(`wait ${options.type}`)
    expect(name).toBeTruthy()
    if (!this.sent.has(options.type)) {
      throw new Error(`timed out waiting for ${options.type}`)
    }
    await this.hooks.get(options.type)?.()
    return { type: options.type, payload: {} }
  }

  send(...types: Array<string>): this {
    for (const type of types) {
      this.sent.add(type)
    }
    return this
  }

  on(name: string, hook: () => void | Promise<void>): this {
    this.hooks.set(name, hook)
    return this
  }
}

function setup(shops: Record<string, Shop>) {
  const fleet = new Fleet(shops)
  const kv = new FakeKV()
  for (const shop of fleet.shops.keys()) {
    kv.setJson(`${PREFIX}${shop}`, '')
  }
  const step = new FakeStep()
  const reports: Array<Error> = []
  const deps: RotationDeps = {
    instanceId: INSTANCE,
    kv,
    namespace: fleet.namespace,
    fatal: (message) => new Fatal(message),
    report: (error) => reports.push(error),
  }
  const run = (params: RotationParams) => runRotation(params, step, deps)
  return { fleet, kv, step, deps, reports, run }
}

/** What an operator sees of a run: the events it waits for and the sleeps, in order (step names aside). */
const waitsAndSleeps = (step: FakeStep): Array<string> =>
  step.log.filter((line) => line.startsWith('wait ') || line.startsWith('sleep '))

/** The deployed configuration reaches the canary's object only after one more `describe` (propagation). */
function propagateLate(fleet: Fleet, step: FakeStep, event: string, deploy: () => void): void {
  let pending = false
  step.on(event, () => void (pending = true))
  const get = fleet.namespace.get
  fleet.namespace.get = (id: never) => {
    const stub = get(id)
    return {
      ...stub,
      describe: async (input: { shop: string }) => {
        const status = await stub.describe(input)
        if (pending) {
          pending = false
          deploy()
        }
        return status
      },
    }
  }
}

const ok = (kids = ['k1'], credFp = 'fp-old'): Shop => ({ state: 'ok', kids, credFp })

function keyringFleet() {
  return setup({
    [CANARY]: ok(),
    'live.myshopify.com': ok(),
    'kept.myshopify.com': ok(),
    'legacy.myshopify.com': { state: 'legacy', kids: ['k1'] },
    'quarantined.myshopify.com': { state: 'needs_reauth', kids: ['k1'] },
  })
}

describe('rotation: keyring', () => {
  it.effect('verifies the deploy, reseals the stragglers after retention, and waits for approval before the drop', () =>
    Effect.gen(function* () {
      const { fleet, kv, step, run } = keyringFleet()
      const start = Date.now()
      step
        .send('keyring-deployed', 'approve-drop', 'keyring-dropped')
        .on('keyring-deployed', () => void (fleet.live.kids = ['k2', 'k1']))
        // The keepalive reseals one live shop during the retention; the other is left for the census.
        .on('retain-old-keys', () => void Object.assign(fleet.shops.get('kept.myshopify.com')!, { kids: ['k2'] }))
        .on('keyring-dropped', () => void (fleet.live.kids = ['k2']))

      const result = yield* Effect.promise(() => run({ kind: 'keyring', canaryShop: CANARY }))

      expect(result).toEqual({
        kind: 'keyring',
        newKid: 'k2',
        dropKids: ['k1'],
        stragglers: {
          total: 2,
          listed: [
            { shop: 'legacy.myshopify.com', state: 'legacy' },
            { shop: 'quarantined.myshopify.com', state: 'needs_reauth' },
          ],
        },
      })
      // The canary and the live shop left on the old kid were rolled (a fresh pair) and resealed under the new kid; the
      // shop the keepalive already resealed was left alone.
      for (const shop of [CANARY, 'live.myshopify.com']) {
        expect(fleet.shops.get(shop)!.kids).toEqual(['k2'])
        expect(fleet.shops.get(shop)!.obtainedAt).toBeGreaterThanOrEqual(start)
      }
      expect(fleet.shops.get('kept.myshopify.com')!.obtainedAt).toBeUndefined()
      expect(waitsAndSleeps(step)).toEqual([
        'sleep lock-settle 2 minutes',
        'wait keyring-deployed',
        'sleep retain-old-keys 90 days',
        'wait approve-drop',
        'wait keyring-dropped',
      ])
      expect(kv.data.has(rotationKeys('keyring').lock)).toBe(false)
    }),
  )

  it.effect('retains the old keys for keyringRetention when one is given (staging rehearsals only)', () =>
    Effect.gen(function* () {
      const { fleet, step, deps, run } = keyringFleet()
      deps.keyringRetention = '2 minutes'
      step
        .send('keyring-deployed', 'approve-drop', 'keyring-dropped')
        .on('keyring-deployed', () => void (fleet.live.kids = ['k2', 'k1']))
        .on('keyring-dropped', () => void (fleet.live.kids = ['k2']))
      yield* Effect.promise(() => run({ kind: 'keyring', canaryShop: CANARY }))
      expect(step.log).toContain('sleep retain-old-keys 2 minutes')
    }),
  )

  it.effect('fails when the deploy is not exactly new,old (and keeps the lock for a human)', () =>
    Effect.gen(function* () {
      const { fleet, kv, step, run } = keyringFleet()
      step.send('keyring-deployed').on('keyring-deployed', () => void (fleet.live.kids = ['k2']))
      yield* rejects(() => run({ kind: 'keyring', canaryShop: CANARY }), /live is \[k2\]/)
      // Fails at once: nothing after the check ran (no canary roll, no retention wait).
      expect(fleet.rollovers).toEqual([])
      expect(waitsAndSleeps(step)).not.toContain('sleep retain-old-keys 90 days')
      expect(kv.data.has(rotationKeys('keyring').lock)).toBe(true)
    }),
  )

  it.effect('retries while the keyring is unchanged, then fails', () =>
    Effect.gen(function* () {
      const { fleet, step, run } = keyringFleet()
      step.send('keyring-deployed')
      yield* rejects(() => run({ kind: 'keyring', canaryShop: CANARY }), 'keyring unchanged')
      expect(fleet.rollovers).toEqual([])
    }),
  )

  it.effect('rides out a deploy that is still propagating when the event arrives', () =>
    Effect.gen(function* () {
      const { fleet, step, run } = keyringFleet()
      step.send('keyring-deployed', 'approve-drop', 'keyring-dropped')
      propagateLate(fleet, step, 'keyring-deployed', () => void (fleet.live.kids = ['k2', 'k1']))
      step.on('keyring-dropped', () => void (fleet.live.kids = ['k2']))
      const result = yield* Effect.promise(() => run({ kind: 'keyring', canaryShop: CANARY }))
      expect(result).toMatchObject({ newKid: 'k2', dropKids: ['k1'] })
    }),
  )

  it.effect('refuses to drop when the keyring changed during the retention', () =>
    Effect.gen(function* () {
      const { fleet, step, run } = keyringFleet()
      step
        .send('keyring-deployed', 'approve-drop', 'keyring-dropped')
        .on('keyring-deployed', () => void (fleet.live.kids = ['k2', 'k1']))
        .on('retain-old-keys', () => void (fleet.live.kids = ['k3', 'k2', 'k1']))
      yield* rejects(() => run({ kind: 'keyring', canaryShop: CANARY }), 'the drop list is stale')
      expect(step.log).not.toContain('wait approve-drop')
    }),
  )

  it.effect('pages the census through the whole registry: at most 200 described and 50 rolled per step', () =>
    Effect.gen(function* () {
      const shops = Object.fromEntries([[CANARY, ok()]])
      for (let i = 0; i < 450; i++) {
        shops[`s${String(i).padStart(3, '0')}.myshopify.com`] = ok()
      }
      const { fleet, step, run } = setup(shops)
      const start = Date.now()
      // What each Workflow step asks of the Durable Objects (DESIGN §7.3: census 200 per step, rolls 50 per step).
      const perStep: Array<{ described: number; rolled: number }> = []
      const inner = step.do.bind(step)
      step.do = async <T>(name: string, config: RotationStepConfig, callback: () => Promise<T>) => {
        perStep.push({ described: 0, rolled: 0 })
        return inner(name, config, callback)
      }
      const get = fleet.namespace.get
      fleet.namespace.get = (id: never) => {
        const stub = get(id)
        return {
          describe: (input: { shop: string }) => {
            perStep.at(-1)!.described++
            return stub.describe(input)
          },
          rollover: (input: { shop: string; obtainedBefore: number }) => {
            perStep.at(-1)!.rolled++
            return stub.rollover(input)
          },
        }
      }
      step
        .send('keyring-deployed', 'approve-drop', 'keyring-dropped')
        .on('keyring-deployed', () => void (fleet.live.kids = ['k2', 'k1']))
        .on('keyring-dropped', () => void (fleet.live.kids = ['k2']))
      const result = yield* Effect.promise(() => run({ kind: 'keyring', canaryShop: CANARY }))
      expect(result).toMatchObject({ stragglers: { total: 0, listed: [] } })
      expect(Math.max(...perStep.map((s) => s.described))).toBeLessThanOrEqual(200)
      expect(Math.max(...perStep.map((s) => s.rolled))).toBeLessThanOrEqual(50)
      for (const s of fleet.shops.values()) {
        expect(s.kids).toEqual(['k2'])
        expect(s.obtainedAt).toBeGreaterThanOrEqual(start)
      }
    }),
  )
})

function secretFleet(extra: Record<string, Shop> = {}) {
  const ctx = setup({
    [CANARY]: ok(),
    'a.myshopify.com': ok(),
    'b.myshopify.com': ok(),
    'c.myshopify.com': ok(),
    ...extra,
  })
  ctx.step.on('api-secret-deployed', () => void (ctx.fleet.live.credFp = 'fp-new'))
  return ctx
}

describe('rotation: api-secret', () => {
  it.effect('verifies the deploy, stages passes under its own keys, and waits for the revoke', () =>
    Effect.gen(function* () {
      const { fleet, kv, step, run } = secretFleet()
      const start = Date.now()
      // A registry marker whose object has no record (uninstalled meanwhile): `none`, not a straggler.
      kv.setJson(`${PREFIX}gone.myshopify.com`, '')
      step.send('api-secret-deployed', 'approve-after-1', 'approve-after-2', 'api-secret-revoked')

      const result = yield* Effect.promise(() => run({ kind: 'api-secret', canaryShop: CANARY, stages: [1, 2] }))

      expect(result).toEqual({
        kind: 'api-secret',
        stragglers: { unrolled: [], notRolled: 0, unimportedLegacy: false },
      })
      // Every shop was rolled onto the new secret: a pair obtained since the rotation started.
      for (const s of fleet.shops.values()) {
        expect(s.credFp).toBe('fp-new')
        expect(s.obtainedAt).toBeGreaterThanOrEqual(start)
      }
      expect(waitsAndSleeps(step)).toEqual([
        'sleep lock-settle 2 minutes',
        'wait api-secret-deployed',
        'sleep settle 10 minutes',
        'wait approve-after-1',
        'wait approve-after-2',
        'wait api-secret-revoked',
      ])
      // The cron's rollover keys are never touched; the rotation's own ones are left with the finished pass.
      const keys = rotationKeys('api-secret')
      expect(
        kv.ops.some((op) => op.key === DEFAULT_ROLLOVER_REQUEST_KEY || op.key === DEFAULT_ROLLOVER_STATE_KEY),
      ).toBe(false)
      expect(kv.data.has(keys.requestKey)).toBe(false)
      expect(JSON.parse(kv.data.get(keys.stateKey)!.value)).toMatchObject({ completedAt: expect.any(Number) })
      expect(kv.data.has(keys.lock)).toBe(false)
    }),
  )

  it.effect('retries while the credentials are unchanged (a secret put elsewhere), then fails', () =>
    Effect.gen(function* () {
      const { fleet, step, run } = setup({ [CANARY]: ok() })
      step.send('api-secret-deployed')
      yield* rejects(() => run({ kind: 'api-secret', canaryShop: CANARY }), 'credentials unchanged')
      expect(fleet.rollovers).toEqual([])
    }),
  )

  it.effect('rides out a secret that is still propagating when the event arrives', () =>
    Effect.gen(function* () {
      const { fleet, step, run } = setup({ [CANARY]: ok(), 'a.myshopify.com': ok() })
      step.send('api-secret-deployed', 'api-secret-revoked')
      propagateLate(fleet, step, 'api-secret-deployed', () => void (fleet.live.credFp = 'fp-new'))
      const result = yield* Effect.promise(() => run({ kind: 'api-secret', canaryShop: CANARY, stages: [] }))
      expect(result).toMatchObject({ stragglers: { notRolled: 0 } })
      expect(fleet.shops.get('a.myshopify.com')!.credFp).toBe('fp-new')
    }),
  )

  it.effect('fails at once when the canary rejects the new secret', () =>
    Effect.gen(function* () {
      const { fleet, step, run } = secretFleet()
      step.send('api-secret-deployed')
      fleet.answer = (shop) =>
        shop === CANARY ? { status: 'failed', kind: 'configuration', code: 'invalid_request', retryAt: 0 } : undefined
      yield* rejects(() => run({ kind: 'api-secret', canaryShop: CANARY }), /failed.*configuration.*invalid_request/)
      // Fails at once: no settle, and no other shop was rolled.
      expect(waitsAndSleeps(step)).not.toContain('sleep settle 10 minutes')
      expect(fleet.rollovers.every((shop) => shop === CANARY)).toBe(true)
    }),
  )

  it.effect('waits for an acknowledgement when shops did not roll or legacy sessions remain', () =>
    Effect.gen(function* () {
      const { step, deps, run } = secretFleet({ 'legacy.myshopify.com': { state: 'legacy', kids: ['k1'] } })
      const legacyKv = new FakeKV()
      legacyKv.setJson('offline_unimported.myshopify.com', {})
      deps.legacyKv = legacyKv
      step.send('api-secret-deployed', 'approve-after-10', 'approve-after-200', 'ack-stragglers', 'api-secret-revoked')

      const result = yield* Effect.promise(() => run({ kind: 'api-secret', canaryShop: CANARY }))

      expect(result).toEqual({
        kind: 'api-secret',
        stragglers: {
          unrolled: [{ shop: 'legacy.myshopify.com', status: 'skipped', code: 'migration_off' }],
          notRolled: 1,
          unimportedLegacy: true,
        },
      })
      expect(step.log).toContain('wait ack-stragglers')
    }),
  )

  it.effect('without an acknowledgement, never reaches the revoke', () =>
    Effect.gen(function* () {
      const { step, run } = secretFleet({ 'legacy.myshopify.com': { state: 'legacy', kids: ['k1'] } })
      step.send('api-secret-deployed', 'approve-after-10', 'approve-after-200', 'api-secret-revoked')
      yield* rejects(() => run({ kind: 'api-secret', canaryShop: CANARY }), 'ack-stragglers')
      expect(step.log).not.toContain('wait api-secret-revoked')
    }),
  )

  it.effect('waits for a resume after the circuit breaker halts a pass, then carries on', () =>
    Effect.gen(function* () {
      const shops: Record<string, Shop> = {}
      for (let i = 0; i < 12; i++) {
        shops[`s${String(i).padStart(2, '0')}.myshopify.com`] = ok()
      }
      const { fleet, kv, step, reports, run } = secretFleet(shops)
      let broken = true
      fleet.answer = (shop) =>
        broken && shop !== CANARY
          ? { status: 'failed', kind: 'configuration', code: 'invalid_request', retryAt: 0 }
          : undefined
      step
        .send('api-secret-deployed', 'resume-stage-all', 'api-secret-revoked')
        .on('resume-stage-all', () => void (broken = false))

      const result = yield* Effect.promise(() => run({ kind: 'api-secret', canaryShop: CANARY, stages: [] }))

      expect(step.log).toContain('wait resume-stage-all')
      expect(reports.some((error) => /halt/i.test(error.message))).toBe(true)
      // The resumed pass finished: every shop rolled, nothing left over, the request cleared.
      expect(result.kind === 'api-secret' && result.stragglers.notRolled).toBe(0)
      expect([...fleet.shops.values()].every((s) => s.credFp === 'fp-new')).toBe(true)
      expect(kv.data.has(rotationKeys('api-secret').requestKey)).toBe(false)
    }),
  )

  it.effect('sleeps and resumes when Shopify throttles a pass', () =>
    Effect.gen(function* () {
      const { fleet, step, run } = secretFleet()
      let throttled = true
      fleet.answer = (shop) =>
        throttled && shop === 'b.myshopify.com'
          ? { status: 'failed', kind: 'transient', code: 'http_429', retryAt: 0 }
          : undefined
      step.send('api-secret-deployed', 'api-secret-revoked').on('stage-all:backoff-0', () => void (throttled = false))
      const result = yield* Effect.promise(() => run({ kind: 'api-secret', canaryShop: CANARY, stages: [] }))
      expect(step.log).toContain('sleep stage-all:backoff-0 5 minutes')
      expect(result.kind === 'api-secret' && result.stragglers.notRolled).toBe(0)
    }),
  )
})

describe('rotation: Workflows limits', () => {
  // Event types: up to 100 characters of [a-zA-Z0-9-_], not starting with '-' (Workflows events reference).
  const EVENT_TYPE = /^[a-zA-Z0-9_][a-zA-Z0-9-_]{0,99}$/

  it.effect('waits only on event types Workflows accepts, including halted-pass resumes', () =>
    Effect.gen(function* () {
      const types = new Set<string>()
      const record = (step: FakeStep) => {
        for (const line of step.log) {
          if (line.startsWith('wait ')) {
            types.add(line.slice('wait '.length))
          }
        }
      }
      const keyring = setup({ [CANARY]: ok() })
      keyring.step
        .send('keyring-deployed', 'approve-drop', 'keyring-dropped')
        .on('keyring-deployed', () => void (keyring.fleet.live.kids = ['k2', 'k1']))
        .on('keyring-dropped', () => void (keyring.fleet.live.kids = ['k2']))
      yield* Effect.promise(() => keyring.run({ kind: 'keyring', canaryShop: CANARY }))
      record(keyring.step)

      const shops = Object.fromEntries([[CANARY, ok()]])
      for (let i = 0; i < 12; i++) {
        shops[`s${String(i).padStart(2, '0')}.myshopify.com`] = ok()
      }
      const secret = setup(shops)
      let broken = true
      secret.fleet.answer = (shop) =>
        broken && shop !== CANARY
          ? { status: 'failed', kind: 'configuration', code: 'invalid_request', retryAt: 0 }
          : undefined
      secret.step
        .send('api-secret-deployed', 'resume-stage-1000', 'approve-after-1000', 'api-secret-revoked')
        .on('api-secret-deployed', () => void (secret.fleet.live.credFp = 'fp-new'))
        .on('resume-stage-1000', () => void (broken = false))
      yield* Effect.promise(() => secret.run({ kind: 'api-secret', canaryShop: CANARY, stages: [1000] }))
      record(secret.step)

      expect([...types].sort()).toEqual([
        'api-secret-deployed',
        'api-secret-revoked',
        'approve-after-1000',
        'approve-drop',
        'keyring-deployed',
        'keyring-dropped',
        'resume-stage-1000',
      ])
      for (const type of types) {
        expect(type).toMatch(EVENT_TYPE)
      }
    }),
  )

  it.effect('caps the stages, keeping a rotation well inside the 10,000-step instance limit', () =>
    Effect.gen(function* () {
      const { step, run } = setup({ [CANARY]: ok() })
      yield* rejects(
        () => run({ kind: 'api-secret', canaryShop: CANARY, stages: [1, 2, 3, 4, 5, 6] }),
        'at most 5 stages',
      )
      expect(step.log).toEqual([])
    }),
  )

  it.effect('keeps every step output small: a census page and a reseal batch stay far below 1 MiB', () =>
    Effect.gen(function* () {
      const shops = Object.fromEntries([[CANARY, ok()]])
      for (let i = 0; i < 400; i++) {
        shops[`${'x'.repeat(40)}-${String(i).padStart(3, '0')}.myshopify.com`] = ok()
      }
      const { fleet, step, run } = setup(shops)
      const sizes: Array<number> = []
      const inner = step.do.bind(step)
      step.do = async <T>(name: string, config: RotationStepConfig, callback: () => Promise<T>) => {
        const value = await inner(name, config, callback)
        sizes.push(value === undefined ? 0 : JSON.stringify(value).length)
        return value
      }
      step
        .send('keyring-deployed', 'approve-drop', 'keyring-dropped')
        .on('keyring-deployed', () => void (fleet.live.kids = ['k2', 'k1']))
        .on('keyring-dropped', () => void (fleet.live.kids = ['k2']))
      yield* Effect.promise(() => run({ kind: 'keyring', canaryShop: CANARY }))
      expect(Math.max(...sizes)).toBeLessThan(64 * 1024)
    }),
  )
})

describe('rotation: guards', () => {
  it.effect.each([
    ['not increasing', [10, 10]],
    ['not positive', [0, 5]],
    ['not integers', [1.5]],
    ['not a list', '10'],
  ] as const)('rejects stages that are %s before taking the lock', ([_, stages]) =>
    Effect.gen(function* () {
      const { step, run } = setup({ [CANARY]: ok() })
      yield* rejects(
        // Workflow params arrive as untyped JSON; the guard against bad ones is what's under test.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion, quality/no-chained-type-assertions
        () => run({ kind: 'api-secret', canaryShop: CANARY, stages: stages as unknown as Array<number> }),
        'stages must be strictly increasing positive integers',
      )
      expect(step.log).toEqual([])
    }),
  )

  it.effect('rejects an unknown kind or a missing canary', () =>
    Effect.gen(function* () {
      const { run } = setup({})
      // Workflow params arrive as untyped JSON.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const unknownKind = yield* rejection(() => run({ kind: 'other' as never, canaryShop: CANARY }))
      expect(Option.getOrUndefined(unknownKind)).toBeInstanceOf(Fatal)
      yield* rejects(() => run({ kind: 'keyring', canaryShop: '' }), 'canaryShop is required')
    }),
  )

  it.effect('refuses a canary that is not live, keeping the lock it took', () =>
    Effect.gen(function* () {
      const { kv, run } = setup({ [CANARY]: { state: 'legacy', kids: ['k1'] } })
      yield* rejects(() => run({ kind: 'keyring', canaryShop: CANARY }), 'canary is legacy')
      expect(JSON.parse(kv.data.get(rotationKeys('keyring').lock)!.value)).toBe(INSTANCE)
    }),
  )

  it.effect('runs one rotation per kind: another instance holding the lock is fatal', () =>
    Effect.gen(function* () {
      const { kv, step, run } = setup({ [CANARY]: ok() })
      kv.setJson(rotationKeys('keyring').lock, 'rotation-0')
      yield* rejects(() => run({ kind: 'keyring', canaryShop: CANARY }), /rotation-0 holds .*rotation:keyring:lock/)
      expect(waitsAndSleeps(step)).toEqual([])
      expect(JSON.parse(kv.data.get(rotationKeys('keyring').lock)!.value)).toBe('rotation-0')
    }),
  )

  it.effect('lets the same instance take its lock again when a step is replayed', () =>
    Effect.gen(function* () {
      const { fleet, kv, step, run } = setup({ [CANARY]: ok() })
      kv.setJson(rotationKeys('keyring').lock, INSTANCE)
      step
        .send('keyring-deployed', 'approve-drop', 'keyring-dropped')
        .on('keyring-deployed', () => void (fleet.live.kids = ['k2', 'k1']))
        .on('keyring-dropped', () => void (fleet.live.kids = ['k2']))
      expect(yield* Effect.promise(() => run({ kind: 'keyring', canaryShop: CANARY }))).toMatchObject({ newKid: 'k2' })
    }),
  )
})

function keyringRun(shops: Record<string, Shop>) {
  const ctx = setup({ [CANARY]: ok(), ...shops })
  ctx.step
    .send('keyring-deployed', 'approve-drop', 'keyring-dropped')
    .on('keyring-deployed', () => void (ctx.fleet.live.kids = ['k2', 'k1']))
    .on('keyring-dropped', () => void (ctx.fleet.live.kids = ['k2']))
  return ctx
}

describe('rotation: review regressions', () => {
  it.effect(
    'of two rotations that both took the lock, the one whose write lost fails before waiting for the deploy',
    () =>
      Effect.gen(function* () {
        const { kv, step, run } = setup({ [CANARY]: ok() })
        step.on('lock-settle', () => kv.setJson(rotationKeys('keyring').lock, 'rotation-2'))
        yield* rejects(() => run({ kind: 'keyring', canaryShop: CANARY }), /rotation-2 took .*rotation:keyring:lock/)
        expect(waitsAndSleeps(step)).toEqual(['sleep lock-settle 2 minutes'])
        expect(JSON.parse(kv.data.get(rotationKeys('keyring').lock)!.value)).toBe('rotation-2')
      }),
  )

  it.effect('one shop that cannot be described or rolled is a straggler, not a failed rotation', () =>
    Effect.gen(function* () {
      const { fleet, run } = keyringRun({ 'live.myshopify.com': ok(), 'broken.myshopify.com': ok() })
      const get = fleet.namespace.get
      fleet.namespace.get = (id: never) => {
        const stub = get(id)
        if ((id as { name: string }).name !== 'broken.myshopify.com') {
          return stub
        }
        return {
          ...stub,
          describe: async () => {
            throw new Error('object keeps throwing')
          },
        }
      }
      const result = yield* Effect.promise(() => run({ kind: 'keyring', canaryShop: CANARY }))
      expect(result).toMatchObject({
        stragglers: { total: 1, listed: [{ shop: 'broken.myshopify.com', state: 'error' }] },
      })
      expect(fleet.shops.get('live.myshopify.com')!.kids).toEqual(['k2'])
    }),
  )

  it.effect('rolls every reseal batch against one pinned time, so a retried batch finds its shops current', () =>
    Effect.gen(function* () {
      const shops: Record<string, Shop> = {}
      for (let i = 0; i < 120; i++) {
        shops[`s${String(i).padStart(3, '0')}.myshopify.com`] = ok()
      }
      const { fleet, run } = keyringRun(shops)
      const seen = new Set<number>()
      const get = fleet.namespace.get
      fleet.namespace.get = (id: never) => {
        const stub = get(id)
        return {
          ...stub,
          rollover: (input: { shop: string; obtainedBefore: number }) => {
            if (input.shop !== CANARY) {
              seen.add(input.obtainedBefore)
            }
            return stub.rollover(input)
          },
        }
      }
      yield* Effect.promise(() => run({ kind: 'keyring', canaryShop: CANARY }))
      expect(seen.size).toBe(1)
    }),
  )

  it.effect('counts every straggler, past the 1000 the pass lists', () =>
    Effect.gen(function* () {
      const shops: Record<string, Shop> = {}
      for (let i = 0; i < 1100; i++) {
        shops[`l${String(i).padStart(4, '0')}.myshopify.com`] = { state: 'legacy', kids: ['k1'] }
      }
      const ctx = setup({ [CANARY]: ok(), ...shops })
      ctx.step
        .on('api-secret-deployed', () => void (ctx.fleet.live.credFp = 'fp-new'))
        .send('api-secret-deployed', 'approve-after-10', 'approve-after-200', 'ack-stragglers', 'api-secret-revoked')
      const result = yield* Effect.promise(() => ctx.run({ kind: 'api-secret', canaryShop: CANARY }))
      expect(result.kind === 'api-secret' && result.stragglers.unrolled).toHaveLength(1000)
      expect(result.kind === 'api-secret' && result.stragglers.notRolled).toBe(1100)
    }),
  )

  it.effect('fails fatally on an invalid canaryShop before acquiring the lock', () =>
    Effect.gen(function* () {
      const ctx = setup({ [CANARY]: ok() })
      const error = yield* rejection(() => ctx.run({ kind: 'keyring', canaryShop: 'not-a-shop' }))
      expect(Option.getOrUndefined(error)).toBeInstanceOf(Fatal)
      expect(yield* Effect.promise(() => ctx.kv.get(rotationKeys('keyring').lock, 'json'))).toBeNull()
    }),
  )

  it.effect('paginates past empty KV pages when checking for unimported legacy sessions', () =>
    Effect.gen(function* () {
      const ctx = setup({ [CANARY]: ok() })
      const legacyKv = new FakeKV()
      legacyKv.setJson('offline_legacy.myshopify.com', { shop: 'legacy.myshopify.com' })
      const list = legacyKv.list.bind(legacyKv)
      let emptyPages = 1
      legacyKv.list = async (opts) =>
        emptyPages-- > 0 ? { keys: [], list_complete: false, cursor: 'c1' } : list({ ...opts, cursor: undefined })
      ctx.deps.legacyKv = legacyKv
      ctx.step
        .on('api-secret-deployed', () => void (ctx.fleet.live.credFp = 'fp-new'))
        .send('api-secret-deployed', 'approve-after-10', 'approve-after-200', 'ack-stragglers', 'api-secret-revoked')
      const result = yield* Effect.promise(() => ctx.run({ kind: 'api-secret', canaryShop: CANARY }))
      expect(result.kind === 'api-secret' && result.stragglers.unimportedLegacy).toBe(true)
    }),
  )

  it.effect('fails census when KV returns an incomplete listing without a cursor', () =>
    Effect.gen(function* () {
      const { kv, run } = keyringRun({ 'live.myshopify.com': ok() })
      const list = kv.list.bind(kv)
      kv.list = async (opts) =>
        opts?.prefix === PREFIX ? { keys: [], list_complete: false, cursor: undefined } : list(opts)
      const error = yield* rejection(() => run({ kind: 'keyring', canaryShop: CANARY }))
      expect(Option.isSome(error)).toBe(true)
      expect(String(Option.getOrUndefined(error))).toMatch(/no cursor/)
    }),
  )
})
