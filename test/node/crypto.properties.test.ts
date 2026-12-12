// Properties of the keyring (src/crypto.ts) and of shop domains (src/shop.ts) over generated inputs.

import { describe, it, layer } from '@effect/vitest'
import { Effect, Schema } from 'effect'

import { makeKeyring, validateKeyring } from '../../src/crypto.js'
import { CryptoLive } from '../../src/services/crypto.js'
import { canonicalShop, offlineId, shopFromOfflineId } from '../../src/shop.js'

const K1 = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA='
const K2 = 'yMfGxcTDwsHAv769vLu6ubi3trW0s7KxsK+urayrqqk='
const SHOP_PATTERN = /^[a-z0-9][a-z0-9_-]*\.myshopify\.com$/

/** Well-formed UTF-16: a lone surrogate can't survive UTF-8 and comes back as U+FFFD (tokens are ASCII). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const Plaintext = Schema.String.check(Schema.makeFilter((text: string) => !LONE_SURROGATE.test(text)))
const Aad = Plaintext
/** A byte of the sealed value to flip, and which bit. */
const Flip = Schema.Struct({
  at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 })),
  bit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 })),
  field: Schema.Literals(['iv', 'ct']),
})

const Key = Schema.Uint8Array.check(Schema.isMinLength(32), Schema.isMaxLength(32))
const base64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes))

/** The part of a shop domain before `.myshopify.com`. */
const ShopName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,30}$/))

const keyring = makeKeyring(`${K1},${K2}`).pipe(Effect.orDie)

layer(CryptoLive)('keyring', (it) => {
  it.effect.prop('opens what it sealed, for any text and associated data', [Plaintext, Aad], ([plaintext, aad]) =>
    Effect.gen(function* () {
      const ring = yield* keyring
      const sealed = yield* ring.seal(plaintext, aad)
      return (yield* ring.open(sealed, aad)) === plaintext
    }),
  )

  it.effect.prop('keeps a leading byte-order mark', [Plaintext], ([plaintext]) =>
    Effect.gen(function* () {
      const ring = yield* keyring
      const text = `﻿${plaintext}`
      return (yield* ring.open(yield* ring.seal(text, 'a|token'), 'a|token')) === text
    }),
  )

  it.effect.prop('binds the ciphertext to its associated data', [Plaintext, Aad, Aad], ([plaintext, aad, other]) =>
    Effect.gen(function* () {
      const ring = yield* keyring
      const sealed = yield* ring.seal(plaintext, aad)
      return other === aad || (yield* ring.open(sealed, other)) === undefined
    }),
  )

  it.effect.prop('opens nothing with a single bit changed', [Plaintext, Flip], ([plaintext, flip]) =>
    Effect.gen(function* () {
      const ring = yield* keyring
      const sealed = yield* ring.seal(plaintext, 'a|token')
      const bytes = new Uint8Array(sealed[flip.field])
      const index = flip.at % bytes.length
      bytes[index] = (bytes[index] ?? 0) ^ (1 << flip.bit)
      return (yield* ring.open({ ...sealed, [flip.field]: bytes }, 'a|token')) === undefined
    }),
  )

  it.effect.prop('opens nothing under an unknown kid', [Plaintext, Schema.String], ([plaintext, kid]) =>
    Effect.gen(function* () {
      const ring = yield* keyring
      const sealed = yield* ring.seal(plaintext, 'a|token')
      return ring.kids.includes(kid) || (yield* ring.open({ ...sealed, kid }, 'a|token')) === undefined
    }),
  )
})

describe('validateKeyring', () => {
  it.prop('never throws, whatever it is given', [Schema.Unknown], ([input]) => {
    const result = validateKeyring(input)
    return result.ok ? result.count > 0 : result.error.length > 0
  })

  it.prop(
    'accepts any list of distinct 32-byte keys, spaced around commas or not',
    [Schema.NonEmptyArray(Key), Schema.Boolean],
    ([keys, spaced]) => {
      const entries = keys.map(base64)
      const result = validateKeyring(entries.join(spaced ? ' , ' : ','))
      const distinct = new Set(entries).size === entries.length
      return distinct ? result.ok && result.count === entries.length : !result.ok
    },
  )

  it.prop(
    'refuses a key of any other length',
    [Schema.Uint8Array.check(Schema.isMaxLength(64)).pipe(Schema.check(Schema.makeFilter((b) => b.length !== 32)))],
    ([bytes]) => !validateKeyring(base64(bytes)).ok,
  )
})

describe('shop domains', () => {
  it.prop('canonical form is a myshopify.com domain, and canonical itself', [Schema.String], ([input]) => {
    const shop = canonicalShop(input)
    return shop === undefined || (SHOP_PATTERN.test(shop) && canonicalShop(shop) === shop)
  })

  it.prop(
    'ignores case, surrounding space and trailing slashes',
    [ShopName, Schema.Boolean, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))],
    ([name, upper, slashes]) => {
      const shop = `${name}.myshopify.com`
      const written = `  ${upper ? shop.toUpperCase() : shop}${'/'.repeat(slashes)} `
      return canonicalShop(written) === shop
    },
  )

  it.prop('round-trips through an offline session id', [ShopName], ([name]) => {
    const shop = `${name}.myshopify.com`
    return shopFromOfflineId(offlineId(shop)) === shop
  })

  it.prop('accepts myshopify.io only when allowed', [ShopName], ([name]) => {
    const shop = `${name}.myshopify.io`
    return canonicalShop(shop) === undefined && canonicalShop(shop, { allowMyshopifyIo: true }) === shop
  })
})
