// Work that must outlive the request that started it (a token call another caller may join, a lazy re-seal): run in
// the instance's scope and kept alive with `ctx.waitUntil`, so a caller that stops waiting doesn't cancel it.

import { Context, Effect, FiberSet, Layer } from 'effect'
import type { Fiber } from 'effect'

export class Background extends Context.Service<
  Background,
  {
    /** Runs `effect` past its caller, in the instance's scope, under `ctx.waitUntil`. */
    fork<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<Fiber.Fiber<A, E>, never, R>
    /** `effect`, kept alive with `ctx.waitUntil` while it runs (for fibers forked elsewhere, e.g. a FiberHandle). */
    keepAlive<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>
  }
>()('@chr33s/shopify-session-storage-do/Background') {
  static layer(waitUntil: (promise: Promise<unknown>) => void): Layer.Layer<Background> {
    const keepAlive = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          let finished: (() => void) | undefined
          waitUntil(
            new Promise<void>((resolve) => {
              finished = resolve
            }),
          )
          return () => finished?.()
        }),
        () => effect,
        (done) => Effect.sync(done),
      )
    return Layer.effect(
      Background,
      Effect.gen(function* () {
        const fibers = yield* FiberSet.make()
        return Background.of({
          fork: (effect) => FiberSet.run(fibers, keepAlive(effect)),
          keepAlive,
        })
      }),
    )
  }
}
