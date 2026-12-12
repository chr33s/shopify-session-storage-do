// What the fleet functions (adapter, backfill, rollover, rotation) share: their failures, KV calls, and how their
// Effect programs run behind the package's Promise API.

import { Clock, Effect, Logger, Result, Schema } from 'effect'

import { causeOf } from '../errors.js'
import type { KvError } from '../errors.js'
import { hostClockService } from '../services/clock.js'
import { kvCall } from '../services/kv.js'
import { jsonLogger } from '../services/reporter.js'
import type { KVNamespaceLike } from '../types.js'

/** A call to a shop's Durable Object failed: an infrastructure error, or an error the object threw. */
export class RpcError extends Schema.TaggedError<RpcError, { readonly brand: unique symbol }>()('RpcError', {
  cause: Schema.Defect(),
}) {}

export const kvGetJson = (kv: KVNamespaceLike, key: string): Effect.Effect<unknown, KvError> =>
  kvCall('get', () => kv.get(key, 'json'))

export const kvPut = (kv: KVNamespaceLike, key: string, value: string): Effect.Effect<void, KvError> =>
  kvCall('put', () => kv.put(key, value))

export const kvDelete = (kv: KVNamespaceLike, key: string): Effect.Effect<void, KvError> =>
  kvCall('delete', () => kv.delete(key))

export const kvList = (
  kv: KVNamespaceLike,
  options: { prefix: string; limit: number; cursor?: string | undefined },
): Effect.Effect<Awaited<ReturnType<KVNamespaceLike['list']>>, KvError> =>
  kvCall('list', () =>
    kv.list({
      prefix: options.prefix,
      limit: options.limit,
      ...(options.cursor !== undefined && { cursor: options.cursor }),
    }),
  )

/** KV refuses a second write to the same key within about a second. */
const KV_SAME_KEY_GAP = 1100

/**
 * Saves a run's progress under one KV key. Between pages it writes at most every `interval` ms, and a failed write
 * only means redoing a page; a `final` write must land, so it retries once past KV's same-key window and otherwise
 * fails with the first error. Answers whether it wrote.
 */
export function progressSaver(
  kv: KVNamespaceLike,
  key: string,
  interval: number,
): (value: string, final: boolean) => Effect.Effect<boolean, KvError> {
  let lastSave = -Infinity
  return (value, final) =>
    Effect.gen(function* () {
      if (!final && (yield* Clock.currentTimeMillis) - lastSave < interval) {
        return false
      }
      const saved = yield* kvPut(kv, key, value).pipe(Effect.result)
      if (Result.isFailure(saved)) {
        if (!final) {
          return false
        }
        yield* Effect.sleep(KV_SAME_KEY_GAP)
        yield* kvPut(kv, key, value).pipe(Effect.mapError(() => saved.failure))
      }
      lastSave = yield* Clock.currentTimeMillis
      return true
    })
}

/** Hands `error` to the caller's `report`, or logs it without one. Best-effort: a throwing `report` never breaks a run. */
export function reportOrLog(report: ((error: Error) => void) | undefined, error: Error): Effect.Effect<void> {
  if (!report) {
    return Effect.logError(error.message)
  }
  return Effect.sync(() => {
    try {
      report(error)
    } catch {
      // Reporting is best-effort.
    }
  })
}

/** An optional positive-integer option, or `fallback`. Anything else is the caller's mistake: `what` names it. */
export function positiveInteger(value: number | undefined, fallback: number, what: string): Effect.Effect<number> {
  if (value === undefined) {
    return Effect.succeed(fallback)
  }
  if (!Number.isInteger(value) || value < 1) {
    return Effect.die(new TypeError(`${what} must be a positive integer`))
  }
  return Effect.succeed(value)
}

/** The original error behind a fleet failure, as the Promise API has always thrown it. */
// oxlint-disable-next-line quality/no-unknown-returns -- rethrown as is: its type is whatever the platform threw.
export function originalError(error: unknown): unknown {
  return error instanceof RpcError ? error.cause : causeOf(error)
}

export const FLEET_LOGGERS: ReadonlySet<Logger.Logger<unknown, unknown>> = new Set([jsonLogger])

/**
 * Runs a fleet program for the Promise API: rejects with the original error, honouring an injected `now`. Services
 * are provided directly rather than as layers, so the per-request adapter calls build nothing.
 */
export function runFleet<A, E>(effect: Effect.Effect<A, E>, now?: () => number): Promise<A> {
  const logged = Effect.provideService(effect, Logger.CurrentLoggers, FLEET_LOGGERS)
  const program = now === undefined ? logged : Effect.provideService(logged, Clock.Clock, hostClockService(now))
  return Effect.runPromise(program).catch((error: unknown) => {
    throw originalError(error)
  })
}
