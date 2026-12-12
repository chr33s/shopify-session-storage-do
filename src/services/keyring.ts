// Sealing at rest (AES-256-GCM; crypto.ts builds the live keyring) and token fingerprints.

import { Context } from 'effect'
import type { Effect } from 'effect'

import type { Sealed } from '../types.js'

export { fingerprint } from '../fingerprint.js'

export class Keyring extends Context.Service<
  Keyring,
  {
    readonly currentKid: string
    /** Current first. */
    readonly kids: ReadonlyArray<string>
    /** Only strings: sealing a non-string would store the text 'undefined' as a token. */
    seal(plaintext: string, aad: string): Effect.Effect<Sealed>
    /** `undefined` when the kid isn't in the keyring or authentication fails: an unreadable value, not an error. */
    open(sealed: Sealed, aad: string): Effect.Effect<string | undefined>
  }
>()('@chr33s/shopify-session-storage-do/Keyring') {}
