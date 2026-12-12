// Single flights (through the core) and the caller's wait budget (src/core/instance.ts, under TestClock).

import { assert, describe, expect, it, layer } from '@effect/vitest'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { waitBounded } from '../../../src/core/instance.js'
import { ShopConfig } from '../../../src/services/shop-config.js'
import { MIN, SHOP, makeHarness, success } from './fakes.js'

const CALLER_WAIT_MS = 1000

const TestLayer = Layer.succeed(
  ShopConfig,
  ShopConfig.of({
    shop: 'a.myshopify.com',
    credFp: 'cred',
    appTokenMode: 'fallback',
    strictSigningKid: false,
    legacyCutoff: 0,
    migrateLegacy: () => false,
    callerWaitMs: CALLER_WAIT_MS,
    mintRetryDelaysMs: [],
  }),
)

describe('single flights', () => {
  it.effect('reports a failed flight once, with its op, and starts a new one for the next call', () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ callerWaitMs: 2000 })
      yield* h.seed({ expires: h.clock.now() + MIN })
      const d = h.tokens.deferRefresh()
      const callers = yield* Effect.forkChild(Effect.all([h.get(), h.get()], { concurrency: 'unbounded' }))
      yield* h.tokens.waitForCalls(1)
      // Storing the outcome fails, so the flight both callers wait on fails: each answers with the current token.
      h.store.failPut = new RangeError('disk')
      yield* Deferred.succeed(d, success(h.clock, { access: 'access-2', refresh: 'refresh-2' }))
      for (const answer of yield* Fiber.join(callers)) {
        expect(answer).toMatchObject({ status: 'ok', session: { accessToken: 'access-1' } })
      }
      expect(h.tokens.calls).toHaveLength(1)
      expect(h.reports.map((r) => r.context)).toEqual([
        { shop: SHOP, op: 'refresh', kind: 'error', code: 'RangeError' },
      ])

      h.store.failPut = undefined
      h.tokens.onRefresh(success(h.clock, { access: 'access-3', refresh: 'refresh-3' }))
      expect(yield* h.get()).toMatchObject({ status: 'ok', session: { accessToken: 'access-3' } })
      expect(h.tokens.calls).toHaveLength(2)
    }),
  )
})

layer(TestLayer)('waitBounded', (it) => {
  it.effect('answers what arrives within the budget', () =>
    Effect.gen(function* () {
      const result = yield* Effect.forkChild(waitBounded(Effect.sleep(999).pipe(Effect.as('done')), {}))
      yield* TestClock.adjust(999)
      assert.strictEqual(yield* Fiber.join(result), 'done')
    }),
  )

  it.effect('gives up at the deadline', () =>
    Effect.gen(function* () {
      const result = yield* Effect.forkChild(waitBounded(Effect.sleep(5000).pipe(Effect.as('done')), {}))
      yield* TestClock.adjust(CALLER_WAIT_MS - 1)
      assert.isUndefined(result.pollUnsafe())
      yield* TestClock.adjust(1)
      assert.isUndefined(yield* Fiber.join(result))
    }),
  )

  it.effect('draws later waits from what is left of the same budget', () =>
    Effect.gen(function* () {
      const budget = {}
      const first = yield* Effect.forkChild(waitBounded(Effect.never, budget))
      yield* TestClock.adjust(600)
      const second = yield* Effect.forkChild(waitBounded(Effect.never, budget))
      yield* TestClock.adjust(399)
      assert.isUndefined(first.pollUnsafe())
      assert.isUndefined(second.pollUnsafe())
      // Both end at the first wait's deadline: the second waited 400 ms, not a budget of its own.
      yield* TestClock.adjust(1)
      assert.isUndefined(yield* Fiber.join(first))
      assert.isUndefined(yield* Fiber.join(second))
    }),
  )

  it.effect('answers undefined on failure', () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* waitBounded(Effect.fail('x'), {}))
      assert.isUndefined(yield* waitBounded(Effect.die('y'), {}))
    }),
  )
})
