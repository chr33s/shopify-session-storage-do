// Helpers for @effect/vitest tests of the package's Promise APIs (the façades over its Effect programs).

import { expect } from '@effect/vitest'
import { Effect, Option, Predicate } from 'effect'

/** What `run`'s promise rejected with, or `None` if it resolved. */
export const rejection = <A>(run: () => Promise<A>): Effect.Effect<Option.Option<unknown>> =>
  Effect.promise(() =>
    run().then(
      () => Option.none(),
      (error: unknown) => Option.some(error),
    ),
  )

/**
 * Runs `run` and asserts it rejects with an Error whose message matches `expected` (a substring or a pattern), as
 * vitest's `rejects.toThrow` does.
 */
export const rejects = <A>(run: () => Promise<A>, expected?: string | RegExp): Effect.Effect<void> =>
  Effect.gen(function* () {
    const settled = yield* rejection(run)
    expect(Option.isSome(settled), 'rejects').toBe(true)
    const error = Option.getOrUndefined(settled)
    expect(Predicate.isError(error), 'rejects with an Error').toBe(true)
    if (expected !== undefined && Predicate.isError(error)) {
      expect(error.message).toMatch(expected)
    }
  })
