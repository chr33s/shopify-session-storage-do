import { beforeAll, describe, expect, it, vi } from '@effect/vitest'
import { Effect, Schema } from 'effect'

import {
  ASSERTION_LIFETIME_S,
  ASSERTION_SKEW_S,
  AppTokenKeyError,
  createAssertionSigner,
  assertionSigner,
} from '../../src/app-token.js'
import type { AssertionSigner } from '../../src/app-token.js'
import { CryptoLive } from '../../src/services/crypto.js'
import { createAppTokenClient } from '../../src/token-client.js'
import type { AppTokenKey, TokenCallResult } from '../../src/types.js'
import { untyped } from './support/untyped.js'

const SHOP = 'test-shop.myshopify.com'
const API_KEY = '0f1e2d3c4b5a69788796a5b4c3d2e1f0'
const KID = 'app-key-2026-11'
const NOW = Date.UTC(2026, 10, 9, 12, 0, 0)
const TOKEN_URL = `https://${SHOP}/admin/oauth/access_token`
const APP_TOKEN = 'shpat_fake-app-token'

type KeyPair = { pem: string; jwk: JsonWebKey; publicKey: CryptoKey }

const decoder = new TextDecoder()

const keyPair = (alg: AppTokenKey['alg'], modulusLength = 2048): Effect.Effect<KeyPair> =>
  Effect.promise(async () => {
    const params =
      alg === 'ES256'
        ? { name: 'ECDSA', namedCurve: 'P-256' }
        : { name: 'RSASSA-PKCS1-v1_5', modulusLength, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }
    const pair = await crypto.subtle.generateKey(params, true, ['sign', 'verify'])
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
    const body = btoa(String.fromCharCode(...pkcs8)).replaceAll(/(.{64})/g, '$1\n')
    return {
      pem: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`,
      jwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
      publicKey: pair.publicKey,
    }
  })

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

const Header = Schema.Struct({ alg: Schema.String, kid: Schema.String, typ: Schema.String })
const Claims = Schema.Struct({
  iss: Schema.String,
  sub: Schema.String,
  aud: Schema.String,
  iat: Schema.Finite,
  exp: Schema.Finite,
  jti: Schema.String,
})
const decodeHeader = Schema.decodeSync(Schema.fromJsonString(Header))
const decodeClaims = Schema.decodeSync(Schema.fromJsonString(Claims))

function decode(jwt: string) {
  const [header = '', claims = '', signature = ''] = jwt.split('.')
  return {
    header: decodeHeader(decoder.decode(fromBase64url(header))),
    claims: decodeClaims(decoder.decode(fromBase64url(claims))),
    input: `${header}.${claims}`,
    signature: fromBase64url(signature),
  }
}

const verifies = (jwt: string, alg: AppTokenKey['alg'], publicKey: CryptoKey): Effect.Effect<boolean> =>
  Effect.promise(() => {
    const { input, signature } = decode(jwt)
    const params = alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' }
    return crypto.subtle.verify(params, publicKey, signature, new TextEncoder().encode(input))
  })

/** The signer on the live crypto services. */
const signerFor = (clientId: string, key: AppTokenKey) =>
  assertionSigner(clientId, key).pipe(
    Effect.map((signer) => ({
      kid: signer.kid,
      sign: (shop: string, nowMs: number) => signer.sign(shop, nowMs).pipe(Effect.provide(CryptoLive), Effect.orDie),
    })),
    Effect.provide(CryptoLive),
  )

const keys = { es256: untyped<KeyPair>(undefined), rs256: untyped<KeyPair>(undefined) }

beforeAll(async () => {
  ;[keys.es256, keys.rs256] = await Effect.runPromise(Effect.all([keyPair('ES256'), keyPair('RS256')]))
})

describe('assertionSigner', () => {
  it.effect.each([
    ['ES256', 'pem'],
    ['ES256', 'jwk'],
    ['RS256', 'pem'],
    ['RS256', 'jwk'],
  ] as const)('signs a verifiable %s assertion from a %s key', ([alg, form]) =>
    Effect.gen(function* () {
      const pair = alg === 'ES256' ? keys.es256 : keys.rs256
      const signer = yield* signerFor(API_KEY, { kid: KID, alg, privateKey: pair[form] })
      const jwt = yield* signer.sign(SHOP, NOW + 999)
      const { header, claims } = decode(jwt)
      expect(header).toEqual({ alg, kid: KID, typ: 'JWT' })
      expect(claims).toEqual({
        iss: API_KEY,
        sub: API_KEY,
        aud: TOKEN_URL,
        iat: NOW / 1000 - ASSERTION_SKEW_S,
        exp: NOW / 1000 - ASSERTION_SKEW_S + ASSERTION_LIFETIME_S,
        jti: expect.stringMatching(/^[0-9a-f-]{36}$/),
      })
      expect(yield* verifies(jwt, alg, pair.publicKey)).toBe(true)
      expect(signer.kid).toBe(KID)
    }),
  )

  it.effect('uses a new jti for every assertion', () =>
    Effect.gen(function* () {
      const signer = yield* signerFor(API_KEY, { kid: KID, alg: 'ES256', privateKey: keys.es256.pem })
      const jtis = new Set<string>()
      for (let i = 0; i < 5; i++) {
        jtis.add(decode(yield* signer.sign(SHOP, NOW)).claims.jti)
      }
      expect(jtis.size).toBe(5)
    }),
  )

  it.effect('accepts a private JWK carrying the public JWK usage fields', () =>
    Effect.gen(function* () {
      const jwk = { ...keys.es256.jwk, use: 'sig', alg: 'ES256', key_ops: ['verify'] }
      const signer = yield* signerFor(API_KEY, { kid: KID, alg: 'ES256', privateKey: jwk })
      expect(yield* verifies(yield* signer.sign(SHOP, NOW), 'ES256', keys.es256.publicKey)).toBe(true)
    }),
  )

  it.effect.each([
    ['no kid', () => ({ kid: '', alg: 'ES256', privateKey: keys.es256.pem }), /kid/],
    ['an unknown alg', () => ({ kid: KID, alg: 'HS256', privateKey: keys.es256.pem }), /ES256 or RS256/],
    [
      'a PKCS#1 PEM',
      () => ({ kid: KID, alg: 'RS256', privateKey: keys.rs256.pem.replaceAll('PRIVATE KEY', 'RSA PRIVATE KEY') }),
      /PKCS#8/,
    ],
    ['an RSA key for ES256', () => ({ kid: KID, alg: 'ES256', privateKey: keys.rs256.pem }), /not a valid ES256/],
    ['an EC key for RS256', () => ({ kid: KID, alg: 'RS256', privateKey: keys.es256.pem }), /not a valid RS256/],
    ['a public JWK', () => ({ kid: KID, alg: 'ES256', privateKey: { ...keys.es256.jwk, d: undefined } }), /no d/],
    ['a JWK of the wrong kty', () => ({ kid: KID, alg: 'ES256', privateKey: keys.rs256.jwk }), /kty EC/],
    [
      'a JWK with another alg',
      () => ({ kid: KID, alg: 'ES256', privateKey: { ...keys.es256.jwk, alg: 'ES384' } }),
      /alg/,
    ],
  ] as const)('rejects %s without echoing key material', ([_, key, message]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(signerFor(API_KEY, untyped<AppTokenKey>(key())))
      expect(error).toBeInstanceOf(AppTokenKeyError)
      expect(error.message).toMatch(message)
      const serialized = `${error.message}\n${error.stack ?? ''}`
      expect(serialized).not.toContain(keys.es256.jwk.d)
      expect(serialized).not.toContain(keys.rs256.jwk.d)
      expect(serialized).not.toContain(keys.rs256.pem.split('\n')[1])
    }),
  )

  it.effect('rejects an RSA key under 2048 bits', () =>
    Effect.gen(function* () {
      const small = yield* keyPair('RS256', 1024)
      const error = yield* Effect.flip(signerFor(API_KEY, { kid: KID, alg: 'RS256', privateKey: small.pem }))
      expect(error).toBeInstanceOf(AppTokenKeyError)
      expect(error.message).toMatch(/RSA-1024/)
    }),
  )

  it.effect('rejects an empty client id', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(signerFor('', { kid: KID, alg: 'ES256', privateKey: keys.es256.pem }))
      expect(error).toBeInstanceOf(AppTokenKeyError)
    }),
  )
})

describe('createAssertionSigner', () => {
  it.effect('signs through the Promise API and rejects with AppTokenKeyError', () =>
    Effect.gen(function* () {
      const signer = yield* Effect.promise(() =>
        createAssertionSigner(API_KEY, { kid: KID, alg: 'ES256', privateKey: keys.es256.pem }),
      )
      const jwt = yield* Effect.promise(() => signer.sign(SHOP, NOW))
      expect(yield* verifies(jwt, 'ES256', keys.es256.publicKey)).toBe(true)
      const error = yield* Effect.flip(
        Effect.tryPromise(() => createAssertionSigner(API_KEY, { kid: '', alg: 'ES256', privateKey: keys.es256.pem })),
      )
      expect(error.cause).toBeInstanceOf(AppTokenKeyError)
    }),
  )
})

type Call = { url: string; init: RequestInit }

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/** The failure half of a result (the test fails if it succeeded). */
function failed(result: TokenCallResult) {
  if (result.outcome === 'success') {
    throw new Error('expected a failure result')
  }
  return result
}

const esSigner = () =>
  Effect.promise(() => createAssertionSigner(API_KEY, { kid: KID, alg: 'ES256', privateKey: keys.es256.pem }))

/** One mint through the Promise client, over a recording fetch. */
const mint = Effect.fnUntraced(function* (
  respond: Response | (() => Response | Promise<Response>),
  signer?: AssertionSigner,
) {
  const calls: Array<Call> = []
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    calls.push({ url: String(input), init })
    return typeof respond === 'function' ? respond() : respond
  })
  const client = createAppTokenClient({
    apiKey: API_KEY,
    signer: signer ?? (yield* esSigner()),
    fetch: untyped<typeof globalThis.fetch>(fetch),
    now: () => NOW,
  })
  return { client, result: yield* Effect.promise(() => client.mint(SHOP)), calls }
})

describe('createAppTokenClient', () => {
  it.effect('posts a form-encoded client credentials grant with a signed assertion and no secret', () =>
    Effect.gen(function* () {
      const { client, result, calls } = yield* mint(
        json({ access_token: APP_TOKEN, expires_in: 3599, scope: 'read_products' }),
      )
      expect(client.kid).toBe(KID)
      expect(calls).toHaveLength(1)
      const [call] = calls
      expect(call!.url).toBe(TOKEN_URL)
      expect(call!.init.method).toBe('POST')
      expect(call!.init.redirect).toBe('manual')
      // Header names are case-insensitive; HttpClient sends them lowercased.
      expect(Object.fromEntries(new Headers(call!.init.headers))).toEqual({
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      })
      const form = new URLSearchParams(String(call!.init.body))
      expect([...form.keys()].sort((a, b) => a.localeCompare(b))).toEqual([
        'client_assertion',
        'client_assertion_type',
        'client_id',
        'grant_type',
      ])
      expect(form.get('grant_type')).toBe('client_credentials')
      expect(form.get('client_id')).toBe(API_KEY)
      expect(form.get('client_assertion_type')).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer')
      expect(yield* verifies(form.get('client_assertion')!, 'ES256', keys.es256.publicKey)).toBe(true)
      // No refresh token is expected from this grant, so none is reported missing.
      expect(result).toEqual({
        outcome: 'success',
        sentAt: NOW,
        accessToken: APP_TOKEN,
        expiresIn: 3599,
        scope: 'read_products',
        missing: [],
      })
    }),
  )

  it.effect('signs a new assertion for every call', () =>
    Effect.gen(function* () {
      const responses = [
        json({ access_token: APP_TOKEN, expires_in: 3600 }),
        json({ access_token: APP_TOKEN, expires_in: 3600 }),
      ]
      const { client, calls } = yield* mint(() => responses.shift()!)
      yield* Effect.promise(() => client.mint(SHOP))
      const assertions = calls.map((call) => new URLSearchParams(String(call.init.body)).get('client_assertion'))
      expect(new Set(assertions).size).toBe(2)
    }),
  )

  it.effect.each([
    [401, 'invalid_client'],
    [400, 'invalid_request'],
    [403, 'unauthorized_client'],
    [400, undefined],
  ] as const)('classifies a %s (%s) as terminal by status alone', ([status, error]) =>
    Effect.gen(function* () {
      const { result } = yield* mint(json(error === undefined ? {} : { error, error_description: 'x' }, status))
      expect(failed(result)).toMatchObject({
        outcome: 'terminal',
        status,
        code: error ?? `http_${status}`,
        ambiguous: false,
      })
    }),
  )

  it.effect.each([
    [429, 'transient', 'http_429'],
    [503, 'transient', 'http_503'],
    [402, 'shop_unavailable', 'http_402'],
    [404, 'shop_unavailable', 'http_404'],
    [423, 'shop_unavailable', 'http_423'],
  ] as const)('classifies a %s as %s', ([status, outcome, code]) =>
    Effect.gen(function* () {
      const { result } = yield* mint(json({ error: 'x' }, status, { 'retry-after': '30' }))
      expect(failed(result)).toMatchObject({ outcome, code, status })
    }),
  )

  it.effect('classifies a 408 as transient, not a rejection', () =>
    Effect.gen(function* () {
      const { result } = yield* mint(json({}, 408))
      expect(failed(result)).toMatchObject({ outcome: 'transient', code: 'http_408', status: 408 })
    }),
  )

  it.effect('honours Retry-After on a 429', () =>
    Effect.gen(function* () {
      const { result } = yield* mint(json({}, 429, { 'retry-after': '120' }))
      expect(failed(result).retryAfterMs).toBe(120_000)
    }),
  )

  it.effect('treats a challenge page as transient', () =>
    Effect.gen(function* () {
      const { result } = yield* mint(
        new Response('<html></html>', { status: 403, headers: { 'content-type': 'text/html' } }),
      )
      expect(failed(result)).toMatchObject({ outcome: 'transient', code: 'challenge' })
    }),
  )

  it.effect('answers configuration without sending when signing fails', () =>
    Effect.gen(function* () {
      const signer: AssertionSigner = { kid: KID, sign: () => Promise.reject(new Error('boom')) }
      const { result, calls } = yield* mint(json({}), signer)
      expect(calls).toHaveLength(0)
      expect(result).toEqual({ outcome: 'configuration', sentAt: NOW, ambiguous: false, code: 'sign_failed' })
    }),
  )

  it.effect('refuses a shop that is not canonical without sending', () =>
    Effect.gen(function* () {
      const signer = yield* esSigner()
      const fetch = vi.fn()
      const client = createAppTokenClient({ apiKey: API_KEY, signer, fetch })
      expect(yield* Effect.promise(() => client.mint('evil.example.com'))).toMatchObject({
        outcome: 'configuration',
        code: 'invalid_shop',
      })
      expect(fetch).not.toHaveBeenCalled()
    }),
  )

  it('throws at creation without an apiKey or a signer', () => {
    expect(() => createAppTokenClient({ apiKey: '', signer: { kid: KID, sign: () => Promise.resolve('') } })).toThrow(
      /apiKey/,
    )
    expect(() => createAppTokenClient({ apiKey: API_KEY, signer: untyped<AssertionSigner>(undefined) })).toThrow(
      /signer/,
    )
  })
})
