// The Effect crypto services the package runs on: AES-256-GCM (Aead), HMAC (Mac), SHA-256 (Digest), signatures
// (Signature, for the client assertion) and randomness, all over WebCrypto so the same code runs in workerd and Node.

import { Layer } from 'effect'
import { Aead, Digest, Mac, SecureRandom, Signature } from 'effect/crypto'

export type CryptoServices = Aead.Aead | Mac.Mac | Digest.Digest | Signature.Signature | SecureRandom.SecureRandom

export const CryptoLive: Layer.Layer<CryptoServices> = Layer.mergeAll(
  Aead.layerWebCrypto,
  Mac.layerWebCrypto,
  Digest.layerWebCrypto,
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))
