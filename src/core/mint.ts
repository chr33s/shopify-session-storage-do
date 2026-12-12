// What both app-token modes share: answering from a cached app token, and the outcome of a mint that failed
// (DESIGN.md §6.10, §6.11).

import { Effect } from 'effect'

import { RecordStore } from '../services/record-store.js'
import { Reporter } from '../services/reporter.js'
import { ShopConfig } from '../services/shop-config.js'
import type { GetSessionResult, ShopRecord, TokenCallResult } from '../types.js'
import { Instance, open, resultContext, scheduleCacheAlarm } from './instance.js'
import type { InstanceState, MintFailure, MintResult } from './instance.js'
import { MINT_BACKOFF, appCacheServable, rejectedMint, strip, validSeconds } from './record.js'

type Failure = Exclude<TokenCallResult, { outcome: 'success' }>

/** Mints Shopify never saw: they say nothing about the shop, so no rejection is stored for them. */
const NOT_SENT = new Set(['sign_failed', 'invalid_shop'])

export function primaryAnswer(shop: string, record: ShopRecord, token: string): GetSessionResult {
  return {
    status: 'ok',
    session: strip({ shop, scope: record.scope, accessToken: token, expires: record.expires }),
    tokenFp: record.tokenFp ?? '',
    source: 'app_token',
  }
}

/** Still-valid cached token when a remint fails inside the pre-expiry window. */
export const serveStalePrimary = Effect.fnUntraced(function* (record: ShopRecord) {
  const { shop } = yield* ShopConfig
  const state = yield* Instance
  if (!appCacheServable(record, state.now()) || !record.token) {
    return undefined
  }
  const token = yield* open(record.token, 'token')
  return token === undefined ? undefined : primaryAnswer(shop, record, token)
})

export function mintSucceeded(state: InstanceState): void {
  state.mintReported = undefined
  state.mintFailure = undefined
  state.mintBackoffUntil = 0
}

export const reportMissingExpiresIn = Effect.fnUntraced(function* (
  result: Extract<TokenCallResult, { outcome: 'success' }>,
) {
  if (validSeconds(result.expiresIn)) {
    return
  }
  const { shop } = yield* ShopConfig
  const reporter = yield* Reporter
  yield* reporter.emit('Shopify app token response missing expires_in', {
    shop,
    op: 'mint',
    kind: 'success',
    code: 'missing_fields',
    requestId: result.requestId,
  })
})

/**
 * Either mode. A transient failure is held in memory for MINT_BACKOFF. A rejection (a 4xx, or a configuration error
 * Shopify answered) is stored on the existing record with a growing hold; no stub is created, as it would outlive a
 * destroy. A mint never sent (NOT_SENT) says nothing about the shop: held in memory only.
 */
export const mintFailed = Effect.fnUntraced(function* (
  kid: string,
  version: number,
  result: Failure,
  primary: boolean,
) {
  const { shop } = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const reporter = yield* Reporter

  const failure: MintFailure = { kind: result.outcome, code: result.code }
  const rejected = (result.outcome === 'terminal' || result.outcome === 'configuration') && !NOT_SENT.has(result.code)
  // Fallback mode reports a rejection as terminal whatever Shopify called it: either way the chain stays the answer.
  const kind = !primary && rejected ? 'terminal' : result.outcome
  const context = resultContext(shop, 'mint', kind, result.code, result)

  if (!rejected) {
    if (primary) {
      state.mintFailure = failure
    }
    state.mintBackoffUntil = state.now() + Math.max(MINT_BACKOFF, result.retryAfterMs ?? 0)
    const key = `${kind}:${result.code}`
    if (state.mintReported !== key) {
      yield* reporter.emit('Shopify app token request failed', context)
    } else {
      yield* reporter.log('Shopify app token request failed', context)
    }
    state.mintReported = key
    if (!primary) {
      return { status: 'failed', failure } satisfies MintResult
    }
    const stale = yield* store.read
    const served = stale ? yield* serveStalePrimary(stale) : undefined
    return strip({ status: 'failed' as const, answer: served, failure }) satisfies MintResult
  }

  const stored = yield* store.critical((tx): boolean => {
    const record = tx.get()
    if (!record || state.version !== version) {
      return false
    }
    const next = { ...record, mintRejected: rejectedMint(record.mintRejected, kid, state.now()) }
    tx.put(next)
    if (primary) {
      scheduleCacheAlarm(tx, state, next, true, { optional: true })
    }
    return true
  })
  // Discarded with the record it was for: a new record's own mint reports if it is refused too.
  if (!stored) {
    yield* reporter.log('Shopify app token request failed', context)
    return { status: 'discarded' } satisfies MintResult
  }
  if (primary) {
    state.mintFailure = failure
  }
  yield* reporter.emit('Shopify app token request failed', context)
  return { status: 'terminal', failure } satisfies MintResult
})
