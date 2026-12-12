import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'

import { createRotateSecretsWorkflow, rotationKeys } from '../../src/workflow.js'
import type { RotateSecretsWorkflowOptions, RotationParams } from '../../src/workflow.js'
import type { RolloverResult, ShopSessionStatus } from '../../src/types.js'
import { FakeKV } from './core/fakes.js'
import { NonRetryableError } from './support/cloudflare-workflows.js'
import { untyped } from './support/untyped.js'

const CANARY = 'canary.myshopify.com'

type ShopState = { state: ShopSessionStatus['state']; kids: Array<string>; credFp: string; obtainedAt?: number }

/** Shop objects behind a namespace binding: what the Workflow can see of them is what it asked through RPC. */
class Objects {
  live = { kids: ['k1'], credFp: 'fp-old' }
  shops = new Map<string, ShopState>()
  /** The location hint of every stub the Workflow asked for. */
  hints: Array<string | undefined> = []
  /** Overrides the default rollover answer; undefined falls through to it. */
  answer: ((shop: string) => RolloverResult | undefined) | undefined

  constructor(shops: Record<string, Omit<ShopState, 'credFp'>>) {
    for (const [shop, s] of Object.entries(shops)) {
      this.shops.set(shop, { ...s, credFp: 'fp-old' })
    }
  }

  readonly namespace = {
    idFromName: (name: string) => ({ name }),
    get: (id: never, options?: { locationHint?: string }) => {
      const { name } = untyped<{ name: string }>(id)
      this.hints.push(options?.locationHint)
      return {
        describe: async ({ shop }: { shop: string }): Promise<ShopSessionStatus> => {
          expect(shop).toBe(name)
          const live = { keyring: { kids: [...this.live.kids] }, credentials: { credFp: this.live.credFp } }
          const s = this.shops.get(shop)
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
          const custom = this.answer?.(shop)
          if (custom) {
            return custom
          }
          const s = this.shops.get(shop)
          if (!s) {
            return { status: 'none' }
          }
          if (s.state !== 'ok') {
            return { status: 'skipped', reason: 'migration_off' }
          }
          const current = s.kids.every((k) => k === this.live.kids[0]) && s.credFp === this.live.credFp
          Object.assign(s, { kids: [this.live.kids[0]], credFp: this.live.credFp, obtainedAt: Date.now() })
          return current ? { status: 'current' } : { status: 'rolled', source: 'refresh' }
        },
      }
    },
  }
}

type Env = { REGISTRY: FakeKV; LEGACY: FakeKV; SHOP_SESSIONS: Objects['namespace']; RETENTION?: string }

/** The platform step: runs each callback once; events the operator sent arrive (running their hook), others time out. */
class Step {
  log: Array<string> = []
  sent = new Set<string>()
  hooks = new Map<string, () => void>()

  do = <T>(_name: string, _config: unknown, callback: () => Promise<T>): Promise<T> => callback()
  sleep = async (_name: string, duration: string) => {
    this.log.push(`sleep ${duration}`)
  }
  waitForEvent = async (_name: string, options: { type: string }) => {
    this.log.push(`wait ${options.type}`)
    if (!this.sent.has(options.type)) {
      throw new Error(`timed out waiting for ${options.type}`)
    }
    this.hooks.get(options.type)?.()
    return { type: options.type, payload: {} }
  }
  send(type: string, hook?: () => void): this {
    this.sent.add(type)
    if (hook) {
      this.hooks.set(type, hook)
    }
    return this
  }
}

function rotate<P extends RotationParams>(
  options: Partial<RotateSecretsWorkflowOptions<Env>>,
  objects: Objects,
  env: Partial<Env>,
  payload: P,
  step: Step,
) {
  const RotateSecrets = createRotateSecretsWorkflow<Env>({
    registry: (e) => ({ kv: e.REGISTRY }),
    namespace: (e) => e.SHOP_SESSIONS,
    ...options,
  })
  const bindings: Env = { REGISTRY: new FakeKV(), LEGACY: new FakeKV(), SHOP_SESSIONS: objects.namespace, ...env }
  const workflow = new RotateSecrets(untyped<ExecutionContext>({}), bindings)
  const event = { payload, instanceId: 'instance-1', timestamp: new Date(), workflowName: 'rotate-secrets' }
  const settled = Effect.promise(() =>
    workflow.run(event, untyped<never>(step)).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  )
  return { bindings, settled }
}

/** A registry KV with a marker for each shop under `prefix`. */
function registry(prefix: string, shops: Iterable<string>): FakeKV {
  const kv = new FakeKV()
  for (const shop of shops) {
    kv.setJson(`${prefix}${shop}`, '')
  }
  return kv
}

describe('createRotateSecretsWorkflow', () => {
  it.effect('runs the rotation with the bindings it is given and fails with NonRetryableError', () =>
    Effect.gen(function* () {
      const objects = new Objects({ [CANARY]: { state: 'legacy', kids: ['k1'] } })
      const { bindings, settled } = rotate(
        { registry: (e) => ({ kv: e.REGISTRY, prefix: 'custom:' }), legacyKv: (e) => e.LEGACY },
        objects,
        {},
        { kind: 'keyring', canaryShop: CANARY },
        new Step(),
      )
      const outcome = yield* settled
      expect(outcome.ok).toBe(false)
      const error = outcome.ok ? undefined : outcome.error
      expect(error).toBeInstanceOf(NonRetryableError)
      expect(String(error)).toMatch('canary is legacy')
      expect(bindings.REGISTRY.data.get(rotationKeys('keyring').lock)?.value).toBe(JSON.stringify('instance-1'))
    }),
  )

  it.effect(
    'completes a keyring rotation over the registry prefix, location hint, myshopify.io setting and retention',
    () =>
      Effect.gen(function* () {
        // A myshopify.io canary is only routable when allowMyshopifyIo reaches the shop calls.
        const canary = 'canary.myshopify.io'
        const objects = new Objects({
          [canary]: { state: 'ok', kids: ['k1'] },
          'live.myshopify.com': { state: 'ok', kids: ['k1'] },
        })
        const step = new Step()
          .send('keyring-deployed', () => void (objects.live.kids = ['k2', 'k1']))
          .send('approve-drop')
          .send('keyring-dropped', () => void (objects.live.kids = ['k2']))
        const start = Date.now()
        const { bindings, settled } = rotate(
          {
            registry: (e) => ({ kv: e.REGISTRY, prefix: 'custom:' }),
            locationHint: 'weur',
            allowMyshopifyIo: true,
            keyringRetention: (e) => e.RETENTION,
          },
          objects,
          // Markers only under the custom prefix: the census finds the live shop only if it lists that prefix.
          { REGISTRY: registry('custom:', objects.shops.keys()), RETENTION: '3 minutes' },
          { kind: 'keyring', canaryShop: canary },
          step,
        )

        const outcome = yield* settled
        expect(outcome).toEqual({
          ok: true,
          value: { kind: 'keyring', newKid: 'k2', dropKids: ['k1'], stragglers: { total: 0, listed: [] } },
        })
        for (const s of objects.shops.values()) {
          expect(s.kids).toEqual(['k2'])
          expect(s.obtainedAt).toBeGreaterThanOrEqual(start)
        }
        expect(step.log).toContain('sleep 3 minutes')
        expect(step.log).not.toContain('sleep 90 days')
        expect(objects.hints.length).toBeGreaterThan(0)
        expect(new Set(objects.hints)).toEqual(new Set(['weur']))
        expect(bindings.REGISTRY.data.has(rotationKeys('keyring').lock)).toBe(false)
      }),
  )

  it.effect('reports a halted pass with the env, and holds the revoke for legacy sessions in legacyKv', () =>
    Effect.gen(function* () {
      const names = [CANARY, ...Array.from({ length: 12 }, (_, i) => `s${String(i).padStart(2, '0')}.myshopify.com`)]
      const objects = new Objects(Object.fromEntries(names.map((shop) => [shop, { state: 'ok', kids: ['k1'] }])))
      let broken = true
      objects.answer = (shop) =>
        broken && shop !== CANARY
          ? { status: 'failed', kind: 'configuration', code: 'invalid_request', retryAt: 0 }
          : undefined
      const step = new Step()
        .send('api-secret-deployed', () => void (objects.live.credFp = 'fp-new'))
        .send('resume-stage-all', () => void (broken = false))
        .send('ack-stragglers')
        .send('api-secret-revoked')
      const legacy = new FakeKV()
      legacy.setJson('offline_unimported.myshopify.com', {})
      const reports: Array<{ message: string; env: Env }> = []
      const { bindings, settled } = rotate(
        { legacyKv: (e) => e.LEGACY, report: (error, env) => reports.push({ message: error.message, env }) },
        objects,
        { REGISTRY: registry('shop-session:', objects.shops.keys()), LEGACY: legacy },
        { kind: 'api-secret', canaryShop: CANARY, stages: [] },
        step,
      )

      const outcome = yield* settled
      expect(outcome).toEqual({
        ok: true,
        value: { kind: 'api-secret', stragglers: { unrolled: [], notRolled: 0, unimportedLegacy: true } },
      })
      expect(step.log).toContain('wait ack-stragglers')
      expect(reports.length).toBeGreaterThan(0)
      expect(reports[0]?.message).toMatch(/halt/i)
      expect(reports[0]?.env).toBe(bindings)
      expect([...objects.shops.values()].every((s) => s.credFp === 'fp-new')).toBe(true)
    }),
  )
})
