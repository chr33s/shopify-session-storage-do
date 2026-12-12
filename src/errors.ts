// Internal failures. Expected outcomes are values (`{ status, … }`, `TokenCallResult`); these are the infrastructure
// failures a caller may catch and handle, carried with their original cause so the RPC boundary can rethrow it.

import { Schema } from 'effect'

/** Durable Object storage (record, alarm-error state or the alarm) failed. */
export class StorageError extends Schema.TaggedError<StorageError, { readonly brand: unique symbol }>()(
  'StorageError',
  {
    cause: Schema.Defect(),
  },
) {}

/** A KV read, write or delete failed (registry markers, the legacy session store). */
export class KvError extends Schema.TaggedError<KvError, { readonly brand: unique symbol }>()('KvError', {
  op: Schema.Literals(['get', 'put', 'delete', 'list']),
  cause: Schema.Defect(),
}) {}

/** The object's configuration is broken (missing credentials, a malformed keyring, ...). Never names a secret. */
export class ConfigurationError extends Schema.TaggedError<ConfigurationError, { readonly brand: unique symbol }>()(
  'ConfigurationError',
  { shop: Schema.String, code: Schema.String, message: Schema.String },
) {}

/** The original error behind an internal failure, for callers outside Effect (RPC, tests). */
// oxlint-disable-next-line quality/no-unknown-returns -- rethrown as is: its type is whatever the platform threw.
export function causeOf(error: unknown): unknown {
  return error instanceof StorageError || error instanceof KvError ? error.cause : error
}
