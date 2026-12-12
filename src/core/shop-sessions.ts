// The per-shop orchestrator behind the Durable Object (DESIGN.md §5, §6), as an Effect service, and the Promise
// façade the Durable Object shell (and the Node tests) run it through. All I/O comes from services, so the same code
// runs in workerd and under Node.

import { Context, Effect, Fiber, Layer, Option, Schema } from 'effect'
import type { ManagedRuntime } from 'effect'

import type { Digest } from 'effect/crypto'

import { causeOf } from '../errors.js'
import {
  DescribeInput as DescribeInputSchema,
  DestroyInput as DestroyInputSchema,
  GetSessionInput as GetSessionInputSchema,
  ImportLegacyInput as ImportLegacyInputSchema,
  InvalidateAndRefreshInput as InvalidateAndRefreshInputSchema,
  PutSessionInput as PutSessionInputSchema,
  ReportUnauthorizedInput as ReportUnauthorizedInputSchema,
  RolloverInput as RolloverInputSchema,
} from '../schema.js'
import type { KvError, StorageError } from '../errors.js'
import type { Background } from '../services/background.js'
import type { Keyring } from '../services/keyring.js'
import type { LegacyStore, Registry } from '../services/kv.js'
import type { RecordStore } from '../services/record-store.js'
import type { Reporter } from '../services/reporter.js'
import { ShopConfig } from '../services/shop-config.js'
import type { Tokens } from '../services/tokens.js'
import type {
  DescribeInput,
  DestroyInput,
  DestroyResult,
  GetSessionInput,
  GetSessionResult,
  ImportLegacyInput,
  ImportLegacyResult,
  InvalidateAndRefreshInput,
  InvalidateAndRefreshResult,
  PutSessionInput,
  PutSessionResult,
  ReportUnauthorizedInput,
  ReportUnauthorizedResult,
  RolloverInput,
  RolloverResult,
  ShopSessionStatus,
  ShopSessionsRpc,
} from '../types.js'
import { alarm } from './alarm.js'
import { chainSession } from './chain.js'
import { fallbackSession } from './fallback.js'
import { Instance, appTokensFor, running } from './instance.js'
import type { Budget } from './instance.js'
import { importLegacy } from './legacy-import.js'
import { describe, destroy, rollover } from './lifecycle.js'
import { invalidateAndRefresh, primarySession } from './primary.js'
import { putSession, reportUnauthorized } from './put.js'
import { clampMinValidity, fallbackApplies } from './record.js'

type Failure = StorageError | KvError

/** What the core runs on; AppTokens is optional (read with `Effect.serviceOption`). */
export type CoreServices =
  | ShopConfig
  | RecordStore
  | Keyring
  | Tokens
  | Registry
  | LegacyStore
  | Reporter
  | Background
  | Instance
  | Digest.Digest

export class ShopSessions extends Context.Service<
  ShopSessions,
  {
    getSession(input: GetSessionInput): Effect.Effect<GetSessionResult, Failure>
    putSession(input: PutSessionInput): Effect.Effect<PutSessionResult, Failure>
    reportUnauthorized(input: ReportUnauthorizedInput): Effect.Effect<ReportUnauthorizedResult, Failure>
    /** App-token primary mode (§6.11): evict a 401'd cache entry and mint again. */
    invalidateAndRefresh(input: InvalidateAndRefreshInput): Effect.Effect<InvalidateAndRefreshResult, Failure>
    destroy(input: DestroyInput): Effect.Effect<DestroyResult, Failure>
    importLegacy(input: ImportLegacyInput): Effect.Effect<ImportLegacyResult, Failure>
    rollover(input: RolloverInput): Effect.Effect<RolloverResult, Failure>
    describe(input: DescribeInput): Effect.Effect<ShopSessionStatus, Failure>
    /** Never fails unless it cannot re-arm itself. */
    readonly alarm: Effect.Effect<void, Failure>
    /** Waits for the token call and the mint in flight, if any, to be applied (tests). */
    readonly settled: Effect.Effect<void>
  }
>()('@chr33s/shopify-session-storage-do/ShopSessions') {
  /** Needs the platform services (ShopConfig, RecordStore, Keyring, Tokens, AppTokens?, Registry, LegacyStore, ...). */
  static readonly layer = Layer.effect(
    ShopSessions,
    Effect.gen(function* () {
      const context = yield* Effect.context<CoreServices>()
      const config = yield* ShopConfig
      // Inputs arrive over RPC unchecked: one that doesn't match its schema (`scope: null`, say) is rejected here,
      // before anything derived from it can be written.
      const run = <A, E>(
        method: keyof typeof inputs,
        input: { shop: string },
        effect: Effect.Effect<A, E, CoreServices>,
      ) =>
        Effect.suspend(() => {
          if (!inputs[method](input)) {
            return Effect.die(new TypeError(`ShopSessions: invalid ${method} input`))
          }
          return input.shop === config.shop ? effect : Effect.die(new TypeError('Shop does not match this object'))
        }).pipe(Effect.provideContext(context))

      return ShopSessions.of({
        getSession: (input) => run('getSession', input, getSession(input)),
        putSession: (input) => run('putSession', input, putSession(input)),
        reportUnauthorized: (input) => run('reportUnauthorized', input, reportUnauthorized(input)),
        invalidateAndRefresh: (input) =>
          run(
            'invalidateAndRefresh',
            input,
            Effect.gen(function* () {
              const { appTokens, primary } = yield* appTokensFor
              if (!primary || Option.isNone(appTokens)) {
                return yield* Effect.die(new TypeError('invalidateAndRefresh requires app-token primary mode'))
              }
              return yield* invalidateAndRefresh(appTokens.value, input)
            }),
          ),
        destroy: (input) => run('destroy', input, destroy(input)),
        importLegacy: (input) => run('importLegacy', input, importLegacy),
        rollover: (input) => run('rollover', input, rollover(input)),
        describe: (input) => run('describe', input, describe),
        alarm: alarm.pipe(Effect.provideContext(context)),
        settled: Effect.gen(function* () {
          const state = yield* Instance
          const fibers: Array<Fiber.Fiber<unknown, unknown>> = [
            running(state.flights.tokenCall),
            running(state.flights.minting),
          ].filter((fiber) => fiber !== undefined)
          yield* Fiber.awaitAll(fibers)
        }).pipe(Effect.provideContext(context)),
      })
    }),
  )
}

const inputs = {
  getSession: Schema.is(GetSessionInputSchema),
  putSession: Schema.is(PutSessionInputSchema),
  reportUnauthorized: Schema.is(ReportUnauthorizedInputSchema),
  invalidateAndRefresh: Schema.is(InvalidateAndRefreshInputSchema),
  destroy: Schema.is(DestroyInputSchema),
  importLegacy: Schema.is(ImportLegacyInputSchema),
  rollover: Schema.is(RolloverInputSchema),
  describe: Schema.is(DescribeInputSchema),
}

const getSession = Effect.fnUntraced(function* (input: GetSessionInput) {
  const minValidity = clampMinValidity(input.minValidityMs)
  const budget: Budget = {}
  const { appTokens, primary } = yield* appTokensFor
  if (primary && Option.isSome(appTokens)) {
    return yield* primarySession(appTokens.value, minValidity, budget)
  }

  const chain = yield* chainSession(minValidity, budget)
  // Never for the library: a session from loadSession would stop authenticate.admin from exchanging, and that
  // exchange is what heals the chain.
  if (input.caller !== 'app' || Option.isNone(appTokens) || !fallbackApplies(chain.answer)) {
    return chain.answer
  }
  return yield* fallbackSession(appTokens.value, minValidity, budget, chain)
})

// ---------------------------------------------------------------------------
// The Promise façade

/** The RPC surface plus the alarm handler, as Promises. One per Durable Object instance. */
export type ShopSessionsHandle = ShopSessionsRpc & {
  alarm(): Promise<void>
  /** Resolves once the token call and the mint in flight, if any, are applied (tests). */
  settled(): Promise<void>
  dispose(): Promise<void>
}

/** Runs the core for one instance. Failures reject with their original error, as an RPC caller would see it. */
export function handleFor(runtime: ManagedRuntime.ManagedRuntime<ShopSessions, unknown>): ShopSessionsHandle {
  const call = <A>(use: (sessions: ShopSessions['Service']) => Effect.Effect<A, Failure>): Promise<A> =>
    runtime.runPromise(Effect.flatMap(ShopSessions, use)).catch((error: unknown) => {
      throw causeOf(error)
    })
  return {
    getSession: (input) => call((s) => s.getSession(input)),
    putSession: (input) => call((s) => s.putSession(input)),
    reportUnauthorized: (input) => call((s) => s.reportUnauthorized(input)),
    invalidateAndRefresh: (input) => call((s) => s.invalidateAndRefresh(input)),
    destroy: (input) => call((s) => s.destroy(input)),
    importLegacy: (input) => call((s) => s.importLegacy(input)),
    rollover: (input) => call((s) => s.rollover(input)),
    describe: (input) => call((s) => s.describe(input)),
    alarm: () => call((s) => s.alarm),
    settled: () => call((s) => s.settled),
    dispose: () => runtime.dispose(),
  }
}
