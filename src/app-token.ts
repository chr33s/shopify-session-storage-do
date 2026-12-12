// Client assertions for the application-only token grant (DESIGN.md §6.10): an ES256 or RS256 JWT signed with
// effect/jose over effect/crypto (WebCrypto underneath, for workerd and Node).

import { Data, Effect, Predicate, Redacted, Schema } from 'effect'
import { KeyFormat, SecureRandom, Signature } from 'effect/crypto'
import { Base64 } from 'effect/encoding'
import { Jwk, Jwt } from 'effect/jose'

import { CryptoLive } from './services/crypto.js'
import type { AppTokenKey } from './types.js'

/** Shopify accepts at most 300 s; a minute leaves room for clock skew without a long replay window. */
export const ASSERTION_LIFETIME_S = 60
/** `iat` is set this far back, so a clock slightly ahead of Shopify's doesn't date an assertion in its future. */
export const ASSERTION_SKEW_S = 5
const MIN_RSA_BITS = 2048
const MAX_RSA_BITS = 8192
const PEM = /^-----BEGIN PRIVATE KEY-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END PRIVATE KEY-----$/

/** A malformed app token key. Messages never contain key material. */
export class AppTokenKeyError extends Data.Error<{ readonly message: string }> {
  override readonly name = 'AppTokenKeyError'
  constructor(message: string) {
    super({ message })
  }
}

/** Signing an assertion failed: nothing was sent (only a broken key can cause it). */
export class SignError extends Schema.TaggedError<SignError, { readonly brand: unique symbol }>()('SignError', {
  cause: Schema.Defect(),
}) {}

/** Signs client assertions (Effect API, as the core's AppTokens endpoint uses it). */
export type Signer = {
  readonly kid: string
  /** A fresh assertion (new `jti`) for one token request to `shop`. */
  sign(shop: string, nowMs: number): Effect.Effect<string, SignError>
}

/** Signer for a Promise caller (the operator scripts). */
export type AssertionSigner = {
  readonly kid: string
  /** A fresh assertion (new `jti`) for one token request to `shop`. */
  sign(shop: string, nowMs: number): Promise<string>
}

/** The client assertion's claims (RFC 7523), in the order they are written. */
const Claims = Schema.Struct({
  iss: Schema.String,
  sub: Schema.String,
  aud: Schema.String,
  iat: Schema.Finite,
  exp: Schema.Finite,
  jti: Schema.String,
})

/**
 * Imports the key (sign only) and checks it fits `alg`. Fails with AppTokenKeyError. The returned signer needs the
 * Signature and SecureRandom services.
 */
export const assertionSigner = Effect.fnUntraced(function* (clientId: string, key: AppTokenKey) {
  if (!Predicate.isObject(key)) {
    return yield* new AppTokenKeyError('The app token key must be an object')
  }
  const { kid, alg, privateKey } = key
  if (!Predicate.isString(kid) || kid.trim() === '') {
    return yield* new AppTokenKeyError('The app token key needs a kid')
  }
  if (alg !== 'ES256' && alg !== 'RS256') {
    return yield* new AppTokenKeyError('The app token key alg must be ES256 or RS256')
  }
  if (!Predicate.isString(clientId) || clientId.trim() === '') {
    return yield* new AppTokenKeyError('The app token key needs the app API key as client id')
  }

  const invalid = (error: unknown) =>
    error instanceof AppTokenKeyError
      ? error
      : new AppTokenKeyError(`The app token key is not a valid ${alg} private key (PKCS#8 PEM or private JWK)`)
  const algorithm = alg === 'ES256' ? Signature.ecdsaP256 : Signature.rsaPkcs1v15Sha256
  const source = yield* Predicate.isString(privateKey)
    ? Effect.map(pemDer(privateKey), (der) => ({ der }))
    : Effect.map(privateJwk(privateKey, alg), (jwk) => ({ jwk }))
  // Decoded first only to read an RSA key's size, so a key Shopify would refuse says why.
  const decoded = yield* (
    'der' in source
      ? KeyFormat.decodePrivate(KeyFormat.pkcs8, algorithm, source.der)
      : KeyFormat.decodePrivate(KeyFormat.jwk, algorithm, source.jwk)
  ).pipe(Effect.mapError(invalid))
  if (alg === 'RS256') {
    const bits = Predicate.hasProperty(decoded.algorithm, 'modulusLength') ? decoded.algorithm.modulusLength : undefined
    if (!Predicate.isNumber(bits) || bits < MIN_RSA_BITS || bits > MAX_RSA_BITS) {
      return yield* new AppTokenKeyError(
        `The app token key is RSA-${String(bits)}; Shopify accepts ${MIN_RSA_BITS}–${MAX_RSA_BITS} bits`,
      )
    }
  }
  const signingKey = yield* (
    'der' in source
      ? Jwk.importPkcs8(Redacted.make(source.der), alg, { kid })
      : Schema.decodeUnknownEffect(Jwk.PrivateJwk)({ ...source.jwk, kid }).pipe(
          Effect.flatMap((jwk) => Jwk.importPrivate(Redacted.make(jwk), alg)),
        )
  ).pipe(Effect.mapError(invalid))

  // The signer keeps the services it was built with, so signing needs nothing from its caller.
  const services = yield* Effect.context<SecureRandom.SecureRandom | Signature.Signature>()
  const signer: Signer = {
    kid,
    sign: (shop, nowMs) =>
      sign(shop, nowMs).pipe(
        Effect.provideContext(services),
        Effect.mapError((cause) => new SignError({ cause })),
      ),
  }
  const sign = Effect.fnUntraced(function* (shop: string, nowMs: number) {
    const random = yield* SecureRandom.SecureRandom
    const iat = Math.floor(nowMs / 1000) - ASSERTION_SKEW_S
    const claims = {
      iss: clientId,
      sub: clientId,
      aud: `https://${shop}/admin/oauth/access_token`,
      iat,
      exp: iat + ASSERTION_LIFETIME_S,
      // Shopify accepts each jti once per app across all stores.
      jti: yield* random.uuidV4(),
    }
    return Redacted.value(yield* Jwt.sign(Claims, claims, signingKey, { typ: 'JWT' }))
  })
  return signer
})

/** assertionSigner for a host outside Effect. Rejects with AppTokenKeyError. */
export async function createAssertionSigner(clientId: string, key: AppTokenKey): Promise<AssertionSigner> {
  const signer = await Effect.runPromise(assertionSigner(clientId, key).pipe(Effect.provide(CryptoLive)))
  return Object.freeze({
    kid: signer.kid,
    sign: (shop: string, nowMs: number) => Effect.runPromise(signer.sign(shop, nowMs)),
  })
}

function pemDer(pem: string): Effect.Effect<Uint8Array, AppTokenKeyError> {
  const match = PEM.exec(pem.trim())
  if (!match?.[1]) {
    return Effect.fail(new AppTokenKeyError('The app token key PEM must be PKCS#8 (-----BEGIN PRIVATE KEY-----)'))
  }
  return Effect.fromResult(Base64.decode(match[1].replaceAll(/\s+/g, ''))).pipe(
    Effect.mapError(() => new AppTokenKeyError('The app token key PEM is not valid base64')),
  )
}

function privateJwk(jwk: JsonWebKey, alg: AppTokenKey['alg']): Effect.Effect<JsonWebKey, AppTokenKeyError> {
  if (!Predicate.isObject(jwk)) {
    return Effect.fail(new AppTokenKeyError('The app token key JWK must be an object'))
  }
  if (!Predicate.isString(jwk.d)) {
    return Effect.fail(new AppTokenKeyError('The app token key JWK is not a private key (no d)'))
  }
  const kty = alg === 'ES256' ? 'EC' : 'RSA'
  if (jwk.kty !== kty) {
    return Effect.fail(new AppTokenKeyError(`The app token key JWK must have kty ${kty} for ${alg}`))
  }
  if (jwk.alg !== undefined && jwk.alg !== alg) {
    return Effect.fail(new AppTokenKeyError(`The app token key JWK alg does not match ${alg}`))
  }
  // Usage fields copied from the public JWK (`use: "sig"`, `key_ops: ["verify"]`) would refuse a signing import.
  const { key_ops: _keyOps, use: _use, ext: _ext, ...rest } = jwk
  return Effect.succeed(rest)
}
