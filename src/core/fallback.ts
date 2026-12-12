// App-token fallback (DESIGN.md §6.10): an application-only token for app callers while the chain can't serve one.

import { Effect } from 'effect'

import { fingerprint } from '../services/keyring.js'
import { RecordStore } from '../services/record-store.js'
import type { CriticalTx } from '../services/record-store.js'
import { Reporter } from '../services/reporter.js'
import { ShopConfig } from '../services/shop-config.js'
import type { AppTokens } from '../services/tokens.js'
import type { FallbackToken, GetSessionResult, ShopRecord } from '../types.js'
import { chainSession } from './chain.js'
import type { ChainAnswer } from './chain.js'
import { Instance, open, seal, single, waitBounded } from './instance.js'
import type { Budget, InstanceState, MintResult } from './instance.js'
import { mintFailed, mintSucceeded, reportMissingExpiresIn } from './mint.js'
import {
  DEFAULT_EXPIRES_IN,
  MINT_BACKOFF,
  SECOND,
  fallbackApplies,
  fallbackFresh,
  mintRejected,
  nonEmpty,
  strip,
  validSeconds,
  withAppTokenFp,
  without,
} from './record.js'

/** Most mints one request starts or joins: one for the chain it was answered from, one if that chain changed. */
export const MAX_MINTS_PER_REQUEST = 2

/**
 * The stored app token, or a new one, in place of the chain's answer. If the chain changes meanwhile (an exchange, a
 * refresh, a destroy), its new answer wins, or stands in for it in turn.
 */
export const fallbackSession = Effect.fnUntraced(function* (
  appTokens: AppTokens['Service'],
  minValidity: number,
  budget: Budget,
  first: ChainAnswer,
) {
  const state = yield* Instance
  const store = yield* RecordStore
  let chain = first
  for (let mints = 0; ; mints++) {
    // Read now, not taken from the chain's answer: a 401 report may have dropped the token since.
    const record = yield* store.read
    if (!record) {
      return chain.answer
    }
    const stored = yield* servedFallback(appTokens, record, minValidity)
    if (stored) {
      return stored
    }
    if (mints >= MAX_MINTS_PER_REQUEST || !mayMint(state, appTokens, record)) {
      return chain.answer
    }

    const minted = yield* waitBounded(runMint(appTokens, chain.version), budget)
    if (minted !== undefined && minted.status !== 'joined' && minted.answer) {
      return minted.answer
    }
    if (state.version !== chain.version) {
      chain = yield* chainSession(minValidity, budget)
      if (!fallbackApplies(chain.answer)) {
        return chain.answer
      }
    } else if (minted === undefined) {
      // Out of budget: the mint finishes for the next caller.
      return chain.answer
    }
  }
})

const servedFallback = Effect.fnUntraced(function* (
  appTokens: AppTokens['Service'],
  record: ShopRecord,
  minValidity: number,
) {
  const { shop } = yield* ShopConfig
  const state = yield* Instance
  const fallback = record.fallback
  // A token minted with another key goes: that key may be revoked, which ends its tokens.
  if (!fallback || fallback.kid !== appTokens.kid) {
    return undefined
  }
  if (!fallbackFresh(fallback, state.now(), minValidity)) {
    return undefined
  }
  // Sealed under a key since dropped from the keyring: mint a new one.
  const token = yield* open(fallback.token, 'fallback')
  return token === undefined ? undefined : fallbackAnswer(shop, record, fallback, token)
})

function fallbackAnswer(shop: string, record: ShopRecord, fallback: FallbackToken, token: string): GetSessionResult {
  return {
    status: 'ok',
    session: strip({ shop, scope: fallback.scope ?? record.scope, accessToken: token, expires: fallback.expires }),
    tokenFp: fallback.tokenFp,
    source: 'app_token',
  }
}

function mayMint(state: InstanceState, appTokens: AppTokens['Service'], record: ShopRecord): boolean {
  const now = state.now()
  return state.mintBackoffUntil <= now && !mintRejected(record, appTokens.kid, now)
}

/** Drops the current app token after a 401, and backs off: a new one may well be refused the same way. */
export function dropFallback(tx: CriticalTx, state: InstanceState, record: ShopRecord, tokenFp: string): void {
  if (record.fallback?.tokenFp !== tokenFp) {
    return
  }
  tx.put(without(record, 'fallback'))
  state.mintBackoffUntil = state.now() + MINT_BACKOFF
}

const runMint = Effect.fnUntraced(function* (appTokens: AppTokens['Service'], version: number) {
  const state = yield* Instance
  const { value, joined } = yield* single(state.flights.minting, 'mint', mint(appTokens, version))
  return joined ? ({ status: 'joined' } satisfies MintResult) : value
})

/**
 * §6.1 steps 1 and 6 only: no `attemptSince` and no alarm, since a lost mint leaves the chain nothing to recover.
 * `version` is the chain's: one replaced or destroyed since needs no app token.
 */
const mint = Effect.fnUntraced(function* (appTokens: AppTokens['Service'], version: number) {
  const { shop } = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const reporter = yield* Reporter
  if (state.version !== version) {
    return { status: 'discarded' } satisfies MintResult
  }

  const result = yield* appTokens.mint(shop)
  // A rejection is stored, so an evicted instance doesn't ask (and report) again; a new chain or a new key lifts it.
  if (result.outcome !== 'success') {
    return yield* mintFailed(appTokens.kid, version, result, false)
  }

  yield* reportMissingExpiresIn(result)
  const token = yield* seal(result.accessToken, 'fallback')
  const tokenFp = yield* fingerprint(result.accessToken)
  const answer = yield* store.critical((tx): GetSessionResult | undefined => {
    const record = tx.get()
    // An exchange, a refresh or a destroy landed meanwhile: the chain no longer needs this token.
    if (!record || state.version !== version) {
      return undefined
    }
    const lifetime = validSeconds(result.expiresIn) ? result.expiresIn * SECOND : DEFAULT_EXPIRES_IN
    // Dated from the send: Shopify may return the token it issued earlier that minute, with its original expiry.
    const obtainedAt = result.sentAt
    const fallback: FallbackToken = strip({
      token,
      tokenFp,
      expires: obtainedAt + lifetime,
      scope: nonEmpty(result.scope),
      kid: appTokens.kid,
      obtainedAt,
    })
    const next = {
      ...without(record, 'mintRejected'),
      fallback,
      appTokenFps: withAppTokenFp(record.appTokenFps, tokenFp),
    }
    tx.put(next)
    return fallbackAnswer(shop, next, fallback, result.accessToken)
  })
  if (!answer) {
    return { status: 'discarded' } satisfies MintResult
  }
  mintSucceeded(state)
  yield* reporter.log('Serving an application-only token', { shop, op: 'mint', kind: 'success', code: 'minted' })
  return { status: 'success', answer } satisfies MintResult
})
