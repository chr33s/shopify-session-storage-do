// The keyring that seals tokens at rest: AES-256-GCM under the first key of
// SHOPIFY_SESSION_ENCRYPTION_KEYS, opened under whichever key the `kid` names.
// effect/crypto over WebCrypto, so the same code runs in workerd and Node.

import { Data, Deferred, Effect, Exit, Predicate, Schema } from 'effect'
import { Aead, Mac, SecureRandom } from 'effect/crypto'
import { Base64, Hex } from 'effect/encoding'

import { Bytes } from './schema.js'
import { CryptoLive } from './services/crypto.js'
import type { CryptoServices } from './services/crypto.js'
import { Keyring } from './services/keyring.js'
import type { Sealed } from './types.js'

export { credentialFingerprint, fingerprint } from './fingerprint.js'

const VARIABLE = 'SHOPIFY_SESSION_ENCRYPTION_KEYS'
const GENERATE = 'generate one with: openssl rand -base64 32'
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const KID_LABEL = 'shop-session-kid'
// Keyrings are per-environment constants; a handful covers tests and multi-env isolates.
const CACHE_LIMIT = 4

const encoder = new TextEncoder()
// ignoreBOM keeps a leading U+FEFF in the plaintext instead of silently stripping it.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** A malformed keyring. Messages name the entry by position and never contain key material. */
export class KeyringError extends Data.Error<{ readonly message: string }> {
  override readonly name = 'KeyringError'
  constructor(message: string) {
    super({ message })
  }
}

/**
 * Parses comma-separated strict base64 keys (standard alphabet, padded, whitespace allowed only around commas),
 * each exactly 32 bytes and all distinct. The first key is current.
 */
export function parseKeyring(input: unknown): Array<Uint8Array<ArrayBuffer>> {
  const value = input
  if (value === undefined || value === null) {
    throw new KeyringError(`${VARIABLE} is not set; ${GENERATE}`)
  }
  if (typeof value !== 'string') {
    throw new KeyringError(`${VARIABLE} must be a string of comma-separated base64 keys`)
  }
  if (value.trim() === '') {
    throw new KeyringError(`${VARIABLE} is empty; ${GENERATE}`)
  }

  const seen = new Map<string, number>()
  return value.split(',').map((raw, index) => {
    const entry = raw.trim()
    const position = index + 1
    if (entry === '') {
      throw new KeyringError(`${VARIABLE} entry ${position} is empty (check for a stray comma)`)
    }
    const bytes = decodeStrict(entry)
    if (!bytes) {
      throw new KeyringError(
        `${VARIABLE} entry ${position} is not valid base64 (standard alphabet, padded, no spaces); ${GENERATE}`,
      )
    }
    if (bytes.length !== KEY_BYTES) {
      throw new KeyringError(`${VARIABLE} entry ${position} is ${bytes.length} bytes, not ${KEY_BYTES}; ${GENERATE}`)
    }
    // Canonical encoding means equal strings iff equal bytes.
    const first = seen.get(entry)
    if (first !== undefined) {
      throw new KeyringError(`${VARIABLE} entry ${position} repeats entry ${first}; every key must be distinct`)
    }
    seen.set(entry, position)
    return bytes
  })
}

/** Synchronous keyring check for deploy scripts. */
export function validateKeyring(input: unknown): { ok: true; count: number } | { ok: false; error: string } {
  try {
    return { ok: true, count: parseKeyring(input).length }
  } catch (error) {
    if (error instanceof KeyringError) {
      return { ok: false, error: error.message }
    }
    throw error
  }
}

/** Imports the keyring. A malformed input fails with KeyringError; key material never leaves the keyring. */
export const makeKeyring = Effect.fnUntraced(function* (input: unknown) {
  const keys = yield* Effect.try({
    try: () => parseKeyring(input),
    catch: (error) => (error instanceof KeyringError ? error : new KeyringError(String(error))),
  })
  const aead = yield* Aead.Aead
  const mac = yield* Mac.Mac
  const random = yield* SecureRandom.SecureRandom
  const entries = yield* Effect.forEach(keys, (raw) =>
    Effect.gen(function* () {
      const tag = yield* mac.sign(yield* Mac.key(Mac.hmacSha256, raw), encoder.encode(KID_LABEL))
      return { kid: Hex.encode(tag.subarray(0, 8)), key: yield* Aead.key(Aead.aes256Gcm, raw) }
    }).pipe(Effect.orDie),
  )
  const [current] = entries
  if (!current) {
    return yield* new KeyringError(`${VARIABLE} is empty; ${GENERATE}`)
  }
  const byKid = new Map<string, Aead.Key>()
  for (const { kid, key } of entries) {
    // A 64-bit collision between distinct keys is practically impossible, but would make records ambiguous.
    if (byKid.has(kid)) {
      return yield* new KeyringError(`${VARIABLE} has two keys with the same kid; replace one of them`)
    }
    byKid.set(kid, key)
  }

  // Shared through createKeyring's cache, so no caller may swap its methods for the others.
  return Object.freeze(
    Keyring.of({
      currentKid: current.kid,
      kids: entries.map((entry) => entry.kid),
      seal: (plaintext, aad) =>
        Effect.gen(function* () {
          // Guards against sealing the string 'undefined' as if it were a token.
          if (!Predicate.isString(plaintext) || !Predicate.isString(aad)) {
            return yield* Effect.die(new TypeError('seal expects a string plaintext and aad'))
          }
          const iv = yield* random.randomBytes(IV_BYTES)
          const ct = yield* aead.encrypt(current.key, encoder.encode(plaintext), {
            nonce: iv,
            aad: encoder.encode(aad),
          })
          return { kid: current.kid, iv, ct } satisfies Sealed
        }).pipe(Effect.orDie),
      // Sealed values come from storage; anything wrong with one makes the record unreadable, never an error.
      open: (sealed, aad) => {
        const key = isSealed(sealed) ? byKid.get(sealed.kid) : undefined
        if (!key) {
          return Effect.undefined
        }
        return aead
          .decrypt(key, new Uint8Array(sealed.ct), { nonce: new Uint8Array(sealed.iv), aad: encoder.encode(aad) })
          .pipe(
            Effect.map((plain) => {
              try {
                return decoder.decode(plain)
              } catch {
                return undefined
              }
            }),
            Effect.orElseSucceed(() => undefined),
          )
      },
    }),
  )
})

const cache = new Map<unknown, Deferred.Deferred<Keyring['Service'], KeyringError>>()

/**
 * makeKeyring, memoized per input for the isolate (keyrings are per-environment constants, and every object in the
 * isolate would otherwise import the same keys). The build in progress is cached too, so objects starting together
 * share one import. A malformed input fails on every call and is never kept.
 */
export const keyringFor = (input: unknown): Effect.Effect<Keyring['Service'], KeyringError, CryptoServices> =>
  Effect.suspend(() => {
    const cached = cache.get(input)
    if (cached) {
      return Deferred.await(cached)
    }
    const pending = Deferred.makeUnsafe<Keyring['Service'], KeyringError>()
    if (cache.size >= CACHE_LIMIT) {
      const oldest = cache.keys().next()
      if (!oldest.done) {
        cache.delete(oldest.value)
      }
    }
    cache.set(input, pending)
    return Effect.uninterruptible(makeKeyring(input)).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit) && cache.get(input) === pending) {
            cache.delete(input)
          }
          Deferred.doneUnsafe(pending, exit)
        }),
      ),
    )
  })

/** keyringFor for a caller outside Effect (tests, scripts). */
export function createKeyring(input: string | undefined): Promise<Keyring['Service']> {
  return Effect.runPromise(keyringFor(input).pipe(Effect.provide(CryptoLive)))
}

// atob is forgiving (skips whitespace, tolerates missing padding and non-zero trailing bits); requiring the input
// to equal its own canonical re-encoding makes the decode strict.
function decodeStrict(entry: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(entry)) {
    return undefined
  }
  const bytes = base64Bytes(entry)
  return bytes && Base64.encode(bytes) === entry ? bytes : undefined
}

/** Forgiving standard base64 (as `atob`); `undefined` when `atob` refuses it. */
export function base64Bytes(text: string): Uint8Array<ArrayBuffer> | undefined {
  let binary: string
  try {
    binary = atob(text)
  } catch {
    return undefined
  }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

/** What storage must hold for a sealed field to be opened at all. */
const SealedValue = Schema.Struct({
  kid: Schema.String,
  iv: Bytes.check(Schema.isMinLength(IV_BYTES), Schema.isMaxLength(IV_BYTES)),
  ct: Bytes.check(Schema.isMinLength(TAG_BYTES)),
})

const isSealed = Schema.is(SealedValue)
