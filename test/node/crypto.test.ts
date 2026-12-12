import { describe, expect, it } from '@effect/vitest'
import { Cause, Effect, Exit } from 'effect'

import { KeyringError, createKeyring, makeKeyring, parseKeyring, validateKeyring } from '../../src/crypto.js'
import { CryptoLive } from '../../src/services/crypto.js'
import type { Sealed } from '../../src/types.js'
import { untyped } from './support/untyped.js'

// Keys are generated at runtime: a secrets scanner runs in CI.

const AAD = 'example.myshopify.com|token'

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length))
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

function newKey(length = 32): string {
  return toBase64(randomBytes(length))
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** The kid computed independently, straight from WebCrypto. */
const expectedKid = (base64: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const raw = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
    const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('shop-session-kid')))
    return hex(mac.subarray(0, 8))
  })

/** The keyring for `input`, on the live crypto services. */
const keyringFor = (input: unknown) => makeKeyring(input).pipe(Effect.provide(CryptoLive), Effect.orDie)

function parseError(input: unknown): KeyringError {
  try {
    parseKeyring(input)
  } catch (error) {
    expect(error).toBeInstanceOf(KeyringError)
    return untyped<KeyringError>(error)
  }
  throw new Error('expected parseKeyring to throw')
}

/** Fails if any 8-character run of a key string shows up in the message. */
function expectNoKeyMaterial(message: string, ...keys: Array<string>): void {
  const leaked: Array<string> = []
  for (const key of keys) {
    for (let i = 0; i + 8 <= key.length; i++) {
      const window = key.slice(i, i + 8)
      if (message.includes(window)) {
        leaked.push(window)
      }
    }
  }
  expect(leaked).toEqual([])
}

function flip(bytes: Uint8Array, index: number): Uint8Array {
  const copy = new Uint8Array(bytes)
  copy[index] = (copy[index] ?? 0) ^ 0x01
  return copy
}

describe('parseKeyring', () => {
  it('decodes keys in order, trimming whitespace around commas', () => {
    const a = randomBytes(32)
    const b = randomBytes(32)
    const keys = parseKeyring(`  ${toBase64(a)} ,\t${toBase64(b)}\n`)
    expect(keys).toEqual([a, b])
  })

  it('accepts a single key', () => {
    expect(parseKeyring(newKey())).toHaveLength(1)
  })

  it('rejects an empty or blank input', () => {
    expect(parseError('').message).toMatch(/SHOPIFY_SESSION_ENCRYPTION_KEYS is empty/)
    expect(parseError('  \n ').message).toMatch(/is empty/)
  })

  it('rejects a missing or non-string input', () => {
    expect(parseError(undefined).message).toMatch(/is not set/)
    expect(parseError(null).message).toMatch(/is not set/)
    expect(parseError(42).message).toMatch(/must be a string/)
    expect(parseError([newKey()]).message).toMatch(/must be a string/)
  })

  it('rejects empty entries from stray commas', () => {
    const a = newKey()
    for (const input of [`${a},`, `,${a}`, `${a},,${newKey()}`, ' , ']) {
      const error = parseError(input)
      expect(error.message).toMatch(/entry \d is empty/)
      expectNoKeyMaterial(error.message, a)
    }
    expect(parseError(`${a}, ,${newKey()}`).message).toMatch(/entry 2 is empty/)
  })

  it.each([16, 31, 33, 64])('rejects a %i-byte key and names the entry', (length) => {
    const good = newKey()
    const bad = newKey(length)
    const error = parseError(`${good},${bad}`)
    expect(error.message).toContain(`entry 2 is ${length} bytes, not 32`)
    expect(error.message).toContain('openssl rand -base64 32')
    expectNoKeyMaterial(error.message, good, bad)
  })

  it('rejects characters outside the standard alphabet', () => {
    // 0xfb 0xff 0xbf encodes to '+/+/', so the url-safe variant differs.
    const bytes = randomBytes(32)
    bytes.set([0xfb, 0xff, 0xbf])
    const standard = toBase64(bytes)
    expect(standard.startsWith('+/+/')).toBe(true)
    expect(parseKeyring(standard)).toHaveLength(1)

    const urlSafe = standard.replaceAll('+', '-').replaceAll('/', '_')
    const bang = `!${standard.slice(1)}`
    const accented = `é${standard.slice(1)}`
    for (const bad of [urlSafe, bang, accented]) {
      const error = parseError(bad)
      expect(error.message).toContain('entry 1 is not valid base64')
      expectNoKeyMaterial(error.message, bad, standard)
    }
  })

  it('rejects whitespace inside a key', () => {
    const key = newKey()
    for (const space of [' ', '\t', '\n', '\r\n']) {
      const bad = `${key.slice(0, 20)}${space}${key.slice(20)}`
      const error = parseError(bad)
      expect(error.message).toContain('entry 1 is not valid base64')
      expectNoKeyMaterial(error.message, key)
    }
  })

  it('rejects missing or extra padding', () => {
    const key = newKey()
    expect(key.endsWith('=')).toBe(true)
    for (const bad of [key.replace(/=+$/, ''), `${key}=`, `${key}==`]) {
      const error = parseError(bad)
      expect(error.message).toContain('entry 1 is not valid base64')
      expectNoKeyMaterial(error.message, key)
    }
  })

  it('rejects a non-canonical encoding (non-zero trailing bits)', () => {
    const key = newKey()
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    // For 32 bytes the last data character carries 4 bits plus 2 padding bits that must be zero.
    const last = key.length - 2
    const value = alphabet.indexOf(key.charAt(last))
    const bad = `${key.slice(0, last)}${alphabet.charAt(value | 1)}=`
    expect(atob(bad)).toBe(atob(key))
    const error = parseError(bad)
    expect(error.message).toContain('not valid base64')
    expectNoKeyMaterial(error.message, key)
  })

  it('rejects duplicate keys and names both entries', () => {
    const a = newKey()
    const b = newKey()
    const error = parseError(`${a}, ${b} ,${a}`)
    expect(error.message).toContain('entry 3 repeats entry 1')
    expectNoKeyMaterial(error.message, a, b)
  })

  it('throws KeyringError with a stable name', () => {
    const error = parseError('nope')
    expect(error.name).toBe('KeyringError')
    expect(error).toBeInstanceOf(Error)
  })
})

describe('validateKeyring', () => {
  it('reports the key count', () => {
    expect(validateKeyring(newKey())).toEqual({ ok: true, count: 1 })
    expect(validateKeyring(`${newKey()}, ${newKey()}, ${newKey()}`)).toEqual({ ok: true, count: 3 })
  })

  it('returns errors instead of throwing, without key material', () => {
    const a = newKey()
    const short = newKey(16)
    const result = validateKeyring(`${a},${short}`)
    expect(result.ok).toBe(false)
    if (result.ok) {
      return
    }
    expect(result.error).toContain('entry 2 is 16 bytes')
    expectNoKeyMaterial(result.error, a, short)

    expect(validateKeyring(undefined)).toEqual({ ok: false, error: expect.stringContaining('is not set') })
    expect(validateKeyring({})).toEqual({ ok: false, error: expect.stringContaining('must be a string') })
    expect(validateKeyring('')).toEqual({ ok: false, error: expect.stringContaining('is empty') })
  })

  it('is synchronous', () => {
    expect(validateKeyring(newKey())).not.toBeInstanceOf(Promise)
  })
})

describe('makeKeyring', () => {
  it.effect('round-trips plaintexts', () =>
    Effect.gen(function* () {
      const keyring = yield* keyringFor(newKey())
      for (const plaintext of ['access-token-value', '', 'tökén ✓ 🔑', '\uFEFFleading-bom', 'x'.repeat(4096)]) {
        const sealed = yield* keyring.seal(plaintext, AAD)
        expect(yield* keyring.open(sealed, AAD)).toBe(plaintext)
      }
    }),
  )

  it.effect('seals with the current kid, a 12-byte IV and a 16-byte tag', () =>
    Effect.gen(function* () {
      const keyring = yield* keyringFor(newKey())
      const plaintext = 'plaintext-marker'
      const sealed = yield* keyring.seal(plaintext, AAD)
      expect(sealed.kid).toBe(keyring.currentKid)
      expect(sealed.iv).toBeInstanceOf(Uint8Array)
      expect(sealed.iv).toHaveLength(12)
      expect(sealed.ct).toBeInstanceOf(Uint8Array)
      expect(sealed.ct).toHaveLength(plaintext.length + 16)
      expect(new TextDecoder().decode(sealed.ct)).not.toContain(plaintext)
    }),
  )

  it.effect('opens values that went through structured clone or sit in a larger buffer', () =>
    Effect.gen(function* () {
      const keyring = yield* keyringFor(newKey())
      const sealed = yield* keyring.seal('access-token-value', AAD)
      expect(yield* keyring.open(structuredClone(sealed), AAD)).toBe('access-token-value')

      const backing = new Uint8Array(sealed.ct.length + 10)
      backing.set(sealed.ct, 5)
      const view = backing.subarray(5, 5 + sealed.ct.length)
      expect(yield* keyring.open({ ...sealed, ct: view }, AAD)).toBe('access-token-value')
    }),
  )

  it.effect('binds the ciphertext to its shop and field', () =>
    Effect.gen(function* () {
      const keyring = yield* keyringFor(newKey())
      const sealed = yield* keyring.seal('access-token-value', AAD)
      expect(yield* keyring.open(sealed, 'other.myshopify.com|token')).toBeUndefined()
      expect(yield* keyring.open(sealed, 'example.myshopify.com|refresh')).toBeUndefined()
      expect(yield* keyring.open(sealed, '')).toBeUndefined()
      expect(yield* keyring.open(sealed, AAD)).toBe('access-token-value')
    }),
  )

  it.effect('rejects tampered ciphertexts, tags and IVs', () =>
    Effect.gen(function* () {
      const keyring = yield* keyringFor(newKey())
      const sealed = yield* keyring.seal('access-token-value', AAD)
      expect(yield* keyring.open({ ...sealed, ct: flip(sealed.ct, 0) }, AAD)).toBeUndefined()
      expect(yield* keyring.open({ ...sealed, ct: flip(sealed.ct, sealed.ct.length - 1) }, AAD)).toBeUndefined()
      expect(yield* keyring.open({ ...sealed, iv: flip(sealed.iv, 0) }, AAD)).toBeUndefined()
      expect(yield* keyring.open({ ...sealed, ct: sealed.ct.subarray(1) }, AAD)).toBeUndefined()
    }),
  )

  it.effect('returns undefined for a kid that is not in the keyring', () =>
    Effect.gen(function* () {
      const a = yield* keyringFor(newKey())
      const b = yield* keyringFor(newKey())
      const sealed = yield* a.seal('access-token-value', AAD)
      expect(yield* b.open(sealed, AAD)).toBeUndefined()
      expect(yield* a.open({ ...sealed, kid: 'ffffffffffffffff' }, AAD)).toBeUndefined()
    }),
  )

  it.effect('returns undefined when the kid names a different key in the keyring', () =>
    Effect.gen(function* () {
      const a = newKey()
      const b = newKey()
      const keyring = yield* keyringFor(`${b},${a}`)
      const sealedUnderA = yield* (yield* keyringFor(a)).seal('access-token-value', AAD)
      expect(yield* keyring.open({ ...sealedUnderA, kid: keyring.currentKid }, AAD)).toBeUndefined()
    }),
  )

  it.effect('returns undefined for malformed sealed values instead of throwing', () =>
    Effect.gen(function* () {
      const keyring = yield* keyringFor(newKey())
      const sealed = yield* keyring.seal('access-token-value', AAD)
      const malformed: Array<unknown> = [
        null,
        undefined,
        'sealed',
        42,
        {},
        { ...sealed, kid: 42 },
        { ...sealed, iv: sealed.iv.subarray(0, 11) },
        { ...sealed, iv: new Uint8Array(16) },
        { ...sealed, iv: Array.from(sealed.iv) },
        { ...sealed, iv: sealed.iv.buffer },
        { ...sealed, iv: new Uint16Array(12) },
        { ...sealed, ct: sealed.ct.subarray(0, 15) },
        { ...sealed, ct: Array.from(sealed.ct) },
        { ...sealed, ct: undefined },
      ]
      for (const value of malformed) {
        // Storage hands back whatever it holds; the type says Sealed, the value need not be one.
        expect(yield* keyring.open(untyped<Sealed>(value), AAD)).toBeUndefined()
      }
      expect(yield* keyring.open(sealed, untyped<string>(undefined))).toBeUndefined()
    }),
  )

  it.effect('refuses to seal a non-string', () =>
    Effect.gen(function* () {
      const keyring = yield* keyringFor(newKey())
      for (const sealing of [
        keyring.seal(untyped<string>(undefined), AAD),
        keyring.seal('value', untyped<string>(undefined)),
      ]) {
        const exit = yield* Effect.exit(sealing)
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(TypeError)
      }
    }),
  )

  it.effect('uses a fresh IV for every seal', () =>
    Effect.gen(function* () {
      const keyring = yield* keyringFor(newKey())
      const sealed = yield* Effect.all(
        Array.from({ length: 256 }, () => keyring.seal('same-plaintext', AAD)),
        { concurrency: 'unbounded' },
      )
      expect(new Set(sealed.map((value) => hex(value.iv))).size).toBe(256)
      expect(new Set(sealed.map((value) => hex(value.ct))).size).toBe(256)
    }),
  )

  it.effect('derives the kid from HMAC-SHA256(key, "shop-session-kid")', () =>
    Effect.gen(function* () {
      const key = newKey()
      const keyring = yield* keyringFor(key)
      expect(keyring.currentKid).toMatch(/^[0-9a-f]{16}$/)
      expect(keyring.currentKid).toBe(yield* expectedKid(key))
    }),
  )

  it.effect('lists every kid, current first', () =>
    Effect.gen(function* () {
      const a = newKey()
      const b = newKey()
      const keyring = yield* keyringFor(`${b},${a}`)
      expect(keyring.kids).toEqual([yield* expectedKid(b), yield* expectedKid(a)])
      expect(keyring.kids[0]).toBe(keyring.currentKid)
    }),
  )

  it.effect('keeps the kid stable per key and distinct across keys', () =>
    Effect.gen(function* () {
      const a = newKey()
      const b = newKey()
      const first = yield* keyringFor(a)
      const again = yield* keyringFor(` ${a}\n`)
      expect(again).not.toBe(first)
      expect(again.currentKid).toBe(first.currentKid)
      expect((yield* keyringFor(b)).currentKid).not.toBe(first.currentKid)
    }),
  )

  it.effect('supports rotation: old values open under the new keyring, new values use the new kid', () =>
    Effect.gen(function* () {
      const a = newKey()
      const b = newKey()
      const old = yield* keyringFor(a)
      const rotated = yield* keyringFor(`${b},${a}`)
      const onlyNew = yield* keyringFor(b)

      const legacy = yield* old.seal('old-value', AAD)
      expect(yield* rotated.open(legacy, AAD)).toBe('old-value')
      expect(yield* onlyNew.open(legacy, AAD)).toBeUndefined()

      expect(rotated.currentKid).toBe(onlyNew.currentKid)
      expect(rotated.currentKid).not.toBe(old.currentKid)
      const fresh = yield* rotated.seal('new-value', AAD)
      expect(fresh.kid).toBe(onlyNew.currentKid)
      expect(yield* onlyNew.open(fresh, AAD)).toBe('new-value')
      expect(yield* old.open(fresh, AAD)).toBeUndefined()
    }),
  )

  it.effect('fails with KeyringError on a malformed keyring, without key material', () =>
    Effect.gen(function* () {
      const short = newKey(16)
      const error = yield* Effect.flip(makeKeyring(short).pipe(Effect.provide(CryptoLive)))
      expect(error).toBeInstanceOf(KeyringError)
      expectNoKeyMaterial(error.message, short)
      expect((yield* Effect.flip(makeKeyring(undefined).pipe(Effect.provide(CryptoLive)))).message).toMatch(
        /is not set/,
      )
    }),
  )
})

describe('createKeyring', () => {
  it.effect('returns a frozen keyring, so a caller cannot change what other callers share', () =>
    Effect.gen(function* () {
      const keyring = yield* Effect.promise(() => createKeyring(newKey()))
      expect(Object.isFrozen(keyring)).toBe(true)
      expect(() => {
        ;(keyring as { currentKid: string }).currentKid = 'other'
      }).toThrow(TypeError)
    }),
  )

  it.effect('opens what an earlier keyring for the same keys sealed, after many other keyrings were made', () =>
    Effect.gen(function* () {
      const key = newKey()
      const keyring = yield* Effect.promise(() => createKeyring(key))
      const sealed = yield* keyring.seal('access-token-value', AAD)
      for (let i = 0; i < 20; i++) {
        yield* Effect.promise(() => createKeyring(newKey()))
      }
      const later = yield* Effect.promise(() => createKeyring(key))
      expect(later.currentKid).toBe(keyring.currentKid)
      expect(yield* later.open(sealed, AAD)).toBe('access-token-value')
    }),
  )

  it.effect('shares one build between callers that start together', () =>
    Effect.gen(function* () {
      const key = newKey()
      const [a, b] = yield* Effect.promise(() => Promise.all([createKeyring(key), createKeyring(key)]))
      expect(b).toBe(a)
    }),
  )

  it.effect('rejects a malformed keyring on every call', () =>
    Effect.gen(function* () {
      const short = newKey(16)
      for (let i = 0; i < 2; i++) {
        const error = yield* Effect.flip(Effect.tryPromise(() => createKeyring(short)))
        expect(error.cause).toBeInstanceOf(KeyringError)
        expectNoKeyMaterial(String(error.cause), short)
      }
      const missing = yield* Effect.flip(Effect.tryPromise(() => createKeyring(undefined)))
      expect(String(missing.cause)).toMatch(/is not set/)
    }),
  )
})
