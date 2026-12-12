// Byte-level compatibility with data 0.2.x stored and with Shopify. Fixtures were produced by the WebCrypto
// implementation before the move to effect/crypto and effect/jose; they must keep opening and matching.

import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { Digest } from 'effect/crypto'

import { createAssertionSigner } from '../../src/app-token.js'
import { createKeyring } from '../../src/crypto.js'
import { credentialFingerprint, fingerprint } from '../../src/fingerprint.js'
import type { Sealed } from '../../src/types.js'

const K1 = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA='
const K2 = 'yMfGxcTDwsHAv769vLu6ubi3trW0s7KxsK+urayrqqk='
const KID1 = '8f755baf19c23604'
const KID2 = '88e896b29f18edd4'
const AAD = 'golden.myshopify.com|token'

const hex = (value: string): Uint8Array =>
  Uint8Array.from(value.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16))

const SEALED: Sealed = {
  kid: KID1,
  iv: hex('100cb1a9682fd5f7718982d3'),
  ct: hex('00b88a8165af91c7071c299f2a7db400911ff51bef52c3af8f202caa0d8577986086c4f8a2f4'),
}
const SEALED_OLD: Sealed = {
  kid: KID2,
  iv: hex('c9e553a26017cfe6a0507a09'),
  ct: hex('9112bea0554c78daa73813c3f23f078e1e92c50caa8ab43d28297abe81828a40bd9b0731'),
}

const base64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (char) => char.charCodeAt(0))

/** AES-256-GCM straight from WebCrypto: what any other reader of the stored bytes would do. */
const referenceOpen = (keyBase64: string, sealed: Sealed, aad: string) =>
  Effect.promise(async () => {
    const key = await crypto.subtle.importKey('raw', base64(keyBase64), 'AES-GCM', false, ['decrypt'])
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(sealed.iv), additionalData: new TextEncoder().encode(aad) },
      key,
      new Uint8Array(sealed.ct),
    )
    return new TextDecoder().decode(plain)
  })

describe('keyring', () => {
  it.effect('derives the same kids', () =>
    Effect.gen(function* () {
      const keyring = yield* Effect.promise(() => createKeyring(`${K1},${K2}`))
      assert.strictEqual(keyring.currentKid, KID1)
      assert.deepStrictEqual([...keyring.kids], [KID1, KID2])
    }),
  )

  it.effect('opens what 0.2.x sealed, under the current and an older key', () =>
    Effect.gen(function* () {
      const keyring = yield* Effect.promise(() => createKeyring(`${K1},${K2}`))
      assert.strictEqual(yield* keyring.open(SEALED, AAD), 'shpat_golden-token ✓')
      assert.strictEqual(yield* keyring.open(SEALED_OLD, 'golden.myshopify.com|refresh'), 'shprt_golden-refresh')
      // Wrong AAD, wrong kid, tampered tag: unreadable, never an error.
      assert.isUndefined(yield* keyring.open(SEALED, 'other.myshopify.com|token'))
      assert.isUndefined(yield* keyring.open({ ...SEALED, kid: 'ffffffffffffffff' }, AAD))
      const tampered = new Uint8Array(SEALED.ct)
      tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 1
      assert.isUndefined(yield* keyring.open({ ...SEALED, ct: tampered }, AAD))
    }),
  )

  it.effect('seals what plain AES-256-GCM opens: 12-byte IV, ciphertext‖tag, AAD bound', () =>
    Effect.gen(function* () {
      const keyring = yield* Effect.promise(() => createKeyring(`${K1},${K2}`))
      const sealed = yield* keyring.seal('shpat_new ✓', AAD)
      assert.strictEqual(sealed.kid, KID1)
      assert.strictEqual(sealed.iv.length, 12)
      assert.strictEqual(sealed.ct.length, new TextEncoder().encode('shpat_new ✓').length + 16)
      assert.strictEqual(yield* referenceOpen(K1, sealed, AAD), 'shpat_new ✓')
      const again = yield* keyring.seal('shpat_new ✓', AAD)
      assert.notDeepEqual(again.iv, sealed.iv)
    }),
  )
})

describe('fingerprints', () => {
  it.effect('are unchanged', () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* fingerprint('shpat_golden-token'), 'S63KmmkmNd_Q9YxZ7nYgIA')
      assert.strictEqual(yield* credentialFingerprint('api-key', 'api-secret'), 'w7YoxamrLJN7g7riqUpOfA')
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  )
})

const Header = Schema.Struct({ alg: Schema.String, kid: Schema.String, typ: Schema.String })
const Claims = Schema.Struct({
  iss: Schema.String,
  sub: Schema.String,
  aud: Schema.String,
  iat: Schema.Finite,
  exp: Schema.Finite,
  jti: Schema.String,
})

/** One base64url JWT part, decoded to JSON and checked against `schema`. */
const decodePart = <S extends Schema.Top>(schema: S, part: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(
    new TextDecoder().decode(base64(part.replaceAll('-', '+').replaceAll('_', '/'))),
  ).pipe(Effect.orDie)

describe('client assertion', () => {
  it.effect('is a compact ES256 JWS with the same header and claims', () =>
    Effect.gen(function* () {
      const pair = yield* Effect.promise(() =>
        crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']),
      )
      const jwk = yield* Effect.promise(() => crypto.subtle.exportKey('jwk', pair.privateKey))
      const signer = yield* Effect.promise(() =>
        createAssertionSigner('client-id', { kid: 'key-1', alg: 'ES256', privateKey: jwk }),
      )
      const token = yield* Effect.promise(() => signer.sign('golden.myshopify.com', 1_800_000_000_000))
      const [header = '', claims = '', signature = ''] = token.split('.')
      assert.deepStrictEqual(yield* decodePart(Header, header), { alg: 'ES256', kid: 'key-1', typ: 'JWT' })
      const { jti, ...rest } = yield* decodePart(Claims, claims)
      assert.deepStrictEqual(rest, {
        iss: 'client-id',
        sub: 'client-id',
        aud: 'https://golden.myshopify.com/admin/oauth/access_token',
        iat: 1_799_999_995,
        exp: 1_800_000_055,
      })
      assert.match(jti, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      const ok = yield* Effect.promise(() =>
        crypto.subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          pair.publicKey,
          base64(signature.replaceAll('-', '+').replaceAll('_', '/').padEnd(88, '=')),
          new TextEncoder().encode(`${header}.${claims}`),
        ),
      )
      assert.isTrue(ok)
    }),
  )
})
