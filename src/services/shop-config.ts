// The shop this instance serves and the settings it runs under (built by the Durable Object shell from its options).

import { Context } from 'effect'

import type { AppTokenMode } from '../types.js'

export class ShopConfig extends Context.Service<
  ShopConfig,
  {
    readonly shop: string
    /** Fingerprint of apiKey + apiSecretKey (see crypto.credentialFingerprint). */
    readonly credFp: string
    /** `primary` only takes effect with an AppTokens service (DESIGN.md §6.11). */
    readonly appTokenMode: AppTokenMode
    /**
     * Primary mode: a cached token from another `signingKid` is a miss, so rolling the JWK remints at once. Otherwise
     * the old kid serves until `renewAfter`.
     */
    readonly strictSigningKid: boolean
    readonly legacyCutoff: number
    /** Read each time it matters, so switching the migration off takes effect without a new instance. */
    readonly migrateLegacy: () => boolean
    /** How long a request waits for a token call before answering without it (CALLER_WAIT). */
    readonly callerWaitMs: number
    /** Delays before primary-mode mint retries (MINT_RETRY_BACKOFF_MS). */
    readonly mintRetryDelaysMs: ReadonlyArray<number>
  }
>()('@chr33s/shopify-session-storage-do/ShopConfig') {}
