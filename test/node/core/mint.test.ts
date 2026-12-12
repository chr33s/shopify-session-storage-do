// mintFailed against the instance state it writes: what a held primary-mode invalidateAndRefresh reports
// (DESIGN.md §6.11) must come from the record the failure was stored on.

import { assert, describe, expect, it } from '@effect/vitest'
import { Context, Effect, Layer } from 'effect'

import { Instance } from '../../../src/core/instance.js'
import { mintFailed } from '../../../src/core/mint.js'
import { hostRuntime } from '../../../src/services/clock.js'
import { Keyring } from '../../../src/services/keyring.js'
import { RecordStore } from '../../../src/services/record-store.js'
import { Reporter } from '../../../src/services/reporter.js'
import { ShopConfig } from '../../../src/services/shop-config.js'
import { CRED_FP, CUTOFF, HOUR, SHOP, failure, fakeStorage, makeHarness } from './fakes.js'
import type { Harness } from './fakes.js'

const KID = 'sig-kid-1'

/** A harness with an installed primary-mode shop, and mintFailed run against its storage on a fresh instance. */
const setup = Effect.fnUntraced(function* () {
  const h = yield* makeHarness({ appTokens: true, appTokenMode: 'primary' })
  const installed = yield* h.core.putSession({
    shop: SHOP,
    session: { shop: SHOP, accessToken: 'oauth-access', expires: h.clock.now() + HOUR, scope: 'read_products' },
  })
  expect(installed).toEqual({ status: 'stored' })
  const context = yield* Layer.build(layerFor(h))
  const state = Context.get(context, Instance)
  const rejection = failure(h.clock, 'terminal', { code: 'invalid_client' })
  assert(rejection.outcome !== 'success')
  const fail = (version: number) => mintFailed(KID, version, rejection, true).pipe(Effect.provide(context))
  return { h, state, fail }
})

function layerFor(h: Harness) {
  const platform = Layer.mergeAll(
    Layer.succeed(
      ShopConfig,
      ShopConfig.of({
        shop: SHOP,
        credFp: CRED_FP,
        appTokenMode: 'primary',
        strictSigningKid: false,
        legacyCutoff: CUTOFF,
        migrateLegacy: () => false,
        callerWaitMs: 200,
        mintRetryDelaysMs: [0, 0, 0],
      }),
    ),
    RecordStore.layer(fakeStorage(h.store, h.alarm)),
    Layer.succeed(Keyring, h.keyring),
    Reporter.layer(SHOP, (error) => {
      h.reports.push(error)
    }),
  )
  return Layer.merge(Instance.layer, platform).pipe(Layer.provide(hostRuntime(h.clock.now)))
}

describe('mintFailed: primary-mode rejection', () => {
  it.effect('a stored rejection is what a held invalidateAndRefresh reports', () =>
    Effect.gen(function* () {
      const { h, state, fail } = yield* setup()
      expect(yield* fail(state.version)).toEqual({
        status: 'terminal',
        failure: { kind: 'terminal', code: 'invalid_client' },
      })
      expect(state.mintFailure).toEqual({ kind: 'terminal', code: 'invalid_client' })
      expect(h.store.record?.mintRejected).toBeDefined()
    }),
  )

  it.effect('a rejection discarded after a reset leaves the new install without a failure', () =>
    Effect.gen(function* () {
      const { h, state, fail } = yield* setup()
      const version = state.version
      state.reset()
      expect(yield* fail(version)).toEqual({ status: 'discarded' })
      expect(state.mintFailure).toBeUndefined()
      expect(h.store.record?.mintRejected).toBeUndefined()
    }),
  )

  it.effect('a rejection discarded with its record leaves no failure behind', () =>
    Effect.gen(function* () {
      const { h, state, fail } = yield* setup()
      h.store.record = undefined
      expect(yield* fail(state.version)).toEqual({ status: 'discarded' })
      expect(state.mintFailure).toBeUndefined()
    }),
  )
})
