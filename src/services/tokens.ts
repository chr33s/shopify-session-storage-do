// Shopify's token endpoint for the refresh-token chain and the application-only grant, as services
// (token-client.ts builds them). Every call resolves to a classified `TokenCallResult`.

import { Clock, Context, Effect } from 'effect'

import type { TokenCallResult } from '../types.js'

export class Tokens extends Context.Service<
  Tokens,
  {
    refresh(shop: string, refreshToken: string): Effect.Effect<TokenCallResult>
    migrate(shop: string, legacyToken: string): Effect.Effect<TokenCallResult>
  }
>()('@chr33s/shopify-session-storage-do/Tokens') {}

/** Present only when an app token key is configured (DESIGN.md §6.10, §6.11). */
export class AppTokens extends Context.Service<
  AppTokens,
  {
    /** The signing key's `kid`. */
    readonly kid: string
    mint(shop: string): Effect.Effect<TokenCallResult>
  }
>()('@chr33s/shopify-session-storage-do/AppTokens') {}

/** A call that died anyway (a bug) counts as one Shopify may have processed, as a thrown fetch would. */
export const classified = (call: Effect.Effect<TokenCallResult>): Effect.Effect<TokenCallResult> =>
  Effect.gen(function* () {
    const sentAt = yield* Clock.currentTimeMillis
    return yield* call.pipe(
      Effect.catchDefect(() =>
        Effect.succeed<TokenCallResult>({ outcome: 'transient', sentAt, ambiguous: true, code: 'exception' }),
      ),
    )
  })
