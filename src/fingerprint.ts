// Unkeyed fingerprints. Shopify tokens and client secrets carry enough entropy
// that a truncated SHA-256 reveals nothing usable, and unlike a keyed MAC it
// stays stable across encryption-key rotation.

import { Effect } from 'effect'
import { Digest } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'

const encoder = new TextEncoder()

const digest16 = Effect.fnUntraced(function* (input: string) {
  const digest = yield* Digest.Digest
  const hash = yield* digest.digest(Digest.sha256, encoder.encode(input))
  return Base64Url.encode(hash.subarray(0, 16))
})

/** Fingerprint of an access, refresh or legacy token. */
export const fingerprint = (token: string): Effect.Effect<string, never, Digest.Digest> =>
  digest16(`shop-session-token|${token}`)

/** Fingerprint of the app credentials the Durable Object calls Shopify with. */
export const credentialFingerprint = (
  apiKey: string,
  apiSecretKey: string,
): Effect.Effect<string, never, Digest.Digest> => digest16(`shop-session-cred|${apiKey}:${apiSecretKey}`)
