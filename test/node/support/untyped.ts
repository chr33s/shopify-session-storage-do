// The one place tests step outside the types on purpose: ill-typed input for validation under test, and platform
// stand-ins (fake ctx, fetch, steps) that implement only what the code under test touches.

/** `value` as a `T` the types would refuse. */
export function untyped<T>(value: unknown): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the point is to pass what the types forbid
  return value as T
}
