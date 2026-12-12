// The clock the package runs under: logical time from the host's `now` (injectable for tests), real monotonic time
// and real timers for waits, and a microtask scheduler.

import { Clock, Effect, Layer, Scheduler } from 'effect'

import { JsonLogger } from './reporter.js'

/** Logical time from `now`; real monotonic time and timers. */
export function hostClock(now: () => number): Layer.Layer<never> {
  return Layer.succeed(Clock.Clock, hostClockService(now))
}

/** The Clock service behind hostClock: wall time from `now`, monotonic time and sleeps from the default clock. */
export function hostClockService(now: () => number): Clock.Clock {
  const base = Clock.Clock.defaultValue()
  const toNanos = () => BigInt(Math.trunc(now())) * 1_000_000n
  return {
    currentTimeMillisUnsafe: now,
    currentTimeMillis: Effect.sync(now),
    currentTimeNanosUnsafe: toNanos,
    currentTimeNanos: Effect.sync(toNanos),
    monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: base.monotonicTimeNanos,
    sleep: (duration) => base.sleep(duration),
  }
}

/** The clock, scheduler and logger the core runs under in a Durable Object. */
export function hostRuntime(now: () => number): Layer.Layer<never> {
  return Layer.mergeAll(
    hostClock(now),
    JsonLogger,
    // Fibers yield on microtasks rather than timers. Critical sections don't depend on it (see RecordStore); it keeps
    // a busy fiber from opening the input gate between steps that don't need to.
    Layer.succeed(Scheduler.Scheduler, new Scheduler.MixedScheduler('sync')),
  )
}
