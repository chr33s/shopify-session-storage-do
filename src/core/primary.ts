// App-token primary mode (DESIGN.md §6.11): offline sessions are a read-through cache of application-only tokens.

import { Effect } from 'effect'

import { Background } from '../services/background.js'
import { Keyring, fingerprint } from '../services/keyring.js'
import { LegacyStore } from '../services/kv.js'
import { RecordStore } from '../services/record-store.js'
import { Reporter } from '../services/reporter.js'
import { ShopConfig } from '../services/shop-config.js'
import type { AppTokens } from '../services/tokens.js'
import type {
  GetSessionResult,
  InvalidateAndRefreshInput,
  InvalidateAndRefreshResult,
  PutSessionInput,
  PutSessionResult,
  RolloverResult,
  ShopRecord,
  TokenCallResult,
} from '../types.js'
import { MAX_MINTS_PER_REQUEST } from './fallback.js'
import {
  Instance,
  deleteLegacyKeys,
  logErrors,
  mergeScope,
  open,
  reportUnreadable,
  scheduleCacheAlarm,
  seal,
  single,
  waitBounded,
  writeMarker,
} from './instance.js'
import type { Budget, MintResult } from './instance.js'
import { importForCaller } from './legacy-import.js'
import { mintFailed, mintSucceeded, primaryAnswer, reportMissingExpiresIn, serveStalePrimary } from './mint.js'
import {
  IGNORED,
  MAX_ROLLOVER_ROUNDS,
  MERGED,
  DEFAULT_EXPIRES_IN,
  MIN_ALARM_DELAY,
  SECOND,
  appCacheFresh,
  holdsLegacyCopy,
  isAppToken,
  isAppTokenCache,
  mintRejected,
  nonEmpty,
  primaryRenewAfter,
  rejectionAfterExchange,
  strip,
  validSeconds,
  withAppTokenFp,
} from './record.js'

const NOT_INSTALLED: InvalidateAndRefreshResult = { status: 'failed', kind: 'terminal', code: 'not_installed' }

/** Primary mode retries only failures a retry within seconds can fix: 5xx, network, timeout (DESIGN.md §6.11). */
function retriesMint(result: TokenCallResult): boolean {
  if (result.outcome !== 'transient' || result.code === 'challenge' || result.retryAfterMs !== undefined) {
    return false
  }
  return result.status === undefined || result.status >= 500
}

function rejectedPrimary(record: ShopRecord, now: number): GetSessionResult {
  return { status: 'needs_reauth', since: record.mintRejected?.since ?? now, reason: 'app_token_rejected' }
}

function tokenlessPrimary(retryAfterMs?: number): GetSessionResult {
  return strip({ status: 'tokenless' as const, reason: 'token_endpoint' as const, retryAfterMs })
}

function refreshed(answer: GetSessionResult): InvalidateAndRefreshResult {
  if (answer.status !== 'ok') {
    throw new TypeError('refreshed: not an ok answer')
  }
  return { status: 'refreshed', session: answer.session, tokenFp: answer.tokenFp }
}

/**
 * Read-through cache for application-only tokens. Legacy refresh-token rows (no `signingKid`) are ignored and
 * overwritten by a fresh mint — no manual migration. A shop without a record is not minted for (§6.10).
 */
export const primarySession = Effect.fnUntraced(function* (
  appTokens: AppTokens['Service'],
  minValidity: number,
  budget: Budget,
) {
  const state = yield* Instance
  const store = yield* RecordStore
  const legacy = yield* LegacyStore
  for (let mints = 0; ; mints++) {
    let record = yield* store.read
    if (!record && mints === 0 && (yield* legacy.enabled)) {
      const imported = yield* importForCaller
      record = yield* store.read
      // As in chainSession: without the legacy copy an installed shop can't be told from an uninstalled one.
      if (!record && !imported) {
        return { status: 'tokenless', reason: 'import_failed' } satisfies GetSessionResult
      }
    }
    // Uninstalled or never installed: minting would create records and markers for arbitrary domains.
    if (!record) {
      return { status: 'none' } satisfies GetSessionResult
    }

    const cached = yield* servedPrimary(appTokens, record, minValidity)
    if (cached) {
      return cached
    }

    const now = state.now()
    if (mintRejected(record, appTokens.kid, now)) {
      // A token cached before the rejection may still work: Shopify answers 401 if it doesn't.
      return (yield* serveStalePrimary(record)) ?? rejectedPrimary(record, now)
    }
    const backoff = state.mintBackoffUntil - now
    if (backoff > 0 || mints >= MAX_MINTS_PER_REQUEST) {
      return (yield* serveStalePrimary(record)) ?? tokenlessPrimary(backoff > 0 ? backoff : undefined)
    }

    const minted = yield* waitBounded(runPrimaryMint(appTokens), budget)
    // Out of budget: the mint finishes for the next caller.
    if (minted === undefined) {
      return (yield* serveStalePrimary(record)) ?? tokenlessPrimary()
    }
    if (minted.answer) {
      return minted.answer
    }
    if (minted.status === 'terminal') {
      const rejected = yield* store.read
      if (!rejected) {
        return { status: 'none' } satisfies GetSessionResult
      }
      return (yield* serveStalePrimary(rejected)) ?? rejectedPrimary(rejected, state.now())
    }
    if (minted.status === 'failed') {
      const retryAfterMs = state.mintBackoffUntil - state.now()
      return tokenlessPrimary(retryAfterMs > 0 ? retryAfterMs : undefined)
    }
    // Discarded: the record changed under the mint (a destroy, an exchange). Look again.
  }
})

/** Only inside the renew window and kid policy, covering `minValidity`. */
const servedPrimary = Effect.fnUntraced(function* (
  appTokens: AppTokens['Service'],
  record: ShopRecord,
  minValidity?: number,
) {
  const config = yield* ShopConfig
  const state = yield* Instance
  const keyring = yield* Keyring
  if (
    !isAppTokenCache(record) ||
    !appCacheFresh(record, {
      now: state.now(),
      signingKid: appTokens.kid,
      strictSigningKid: config.strictSigningKid,
      minValidity,
    })
  ) {
    return undefined
  }
  const token = yield* open(record.token, 'token')
  if (token === undefined) {
    yield* reportUnreadable
    return undefined
  }
  if (record.token.kid !== keyring.currentKid) {
    // Lazy re-encryption, off the request path: a failure here must not fail an answer already in hand.
    yield* (yield* Background).fork(resealPrimary(record, token).pipe(logErrors('reseal')))
  }
  return primaryAnswer(config.shop, record, token)
})

const resealPrimary = Effect.fnUntraced(function* (record: ShopRecord & { tokenFp: string }, plain: string) {
  const keyring = yield* Keyring
  const store = yield* RecordStore
  const token = yield* seal(plain, 'token')
  yield* store.critical((tx) => {
    const current = tx.get()
    if (!isAppTokenCache(current) || current.tokenFp !== record.tokenFp) {
      return
    }
    if (current.token.kid === keyring.currentKid) {
      return
    }
    tx.put({ ...current, token })
  })
})

/**
 * Library writes only mark the shop installed (and drop any refresh-token chain); the next `getSession` mints. A
 * tokenless issued write-back (a 401) on the cached token clears its window.
 */
export const putPrimary = Effect.fnUntraced(function* (input: PutSessionInput) {
  const config = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const session = input.session
  const issued = input.issued
  if (issued) {
    return yield* store.critical((tx): PutSessionResult => {
      const record = tx.get()
      if (!record) {
        return IGNORED
      }
      if (record.tokenFp !== issued.tokenFp) {
        // An older app token written back (a late 401 on a replaced token): the cached one is not affected.
        return isAppToken(record, issued.tokenFp) ? MERGED : IGNORED
      }
      if (!nonEmpty(session.accessToken)) {
        if (isAppTokenCache(record) && !(record.tokenInvalid && record.renewAfter === 0)) {
          tx.put({ ...record, renewAfter: 0, tokenInvalid: true })
        }
        return MERGED
      }
      mergeScope(tx, record, session.scope)
      return MERGED
    })
  }

  const accessToken = nonEmpty(session.accessToken)
  if (!accessToken) {
    return IGNORED
  }

  const accessFp = yield* fingerprint(accessToken)
  const now = state.now()
  type Outcome = { result: PutSessionResult; created?: ShopRecord; legacyCopy?: boolean }
  const outcome = yield* store.critical((tx): Outcome => {
    const existing = tx.get()
    // An untagged copy of the cached app token: only its scope can be new.
    if (isAppTokenCache(existing) && existing.tokenFp === accessFp) {
      mergeScope(tx, existing, session.scope)
      return { result: MERGED }
    }
    // An untagged copy of an older app token: never replaces the cache.
    if (isAppToken(existing, accessFp)) {
      return { result: MERGED }
    }
    // An install / reinstall, or authenticate.admin exchanging because loadSession found no token: drop the
    // refresh-token vault and let the next load mint. A rejection stands, shortened: the exchange runs on every
    // admin request while the mint is refused, and must not turn each one into another refused mint.
    const next: ShopRecord = strip({
      v: 1 as const,
      shop: config.shop,
      scope: nonEmpty(session.scope) ?? existing?.scope,
      pairObtainedAt: now,
      source: 'exchange' as const,
      mintRejected: rejectionAfterExchange(existing?.mintRejected, now),
      appTokenFps: existing?.appTokenFps,
    })
    tx.put(next)
    state.version++
    scheduleCacheAlarm(tx, state, next, true, { optional: true })
    return {
      result: { status: 'stored' },
      created: existing ? undefined : next,
      legacyCopy: existing !== undefined && holdsLegacyCopy(existing),
    }
  })
  if (outcome.created) {
    yield* writeMarker(outcome.created.pairObtainedAt).pipe(logErrors('put'))
  }
  // The legacy row this replaced kept its KV copy for a migration that will never run now.
  if (outcome.legacyCopy) {
    yield* deleteLegacyKeys.pipe(logErrors('put'))
  }
  return outcome.result
})

/** Unlike the fallback's, a joiner gets the outcome: the token is the shop's. */
const runPrimaryMint = Effect.fnUntraced(function* (appTokens: AppTokens['Service']) {
  const state = yield* Instance
  const { value } = yield* single(state.flights.minting, 'mint', mintPrimary(appTokens))
  return value
})

/**
 * Retries 5xx / network / timeout (new assertion / `jti` each attempt); a 4xx, a challenge or a `Retry-After` ends
 * the attempts. A destroy or an exchange since `version` was captured discards the result.
 */
const mintPrimary = Effect.fnUntraced(function* (appTokens: AppTokens['Service']) {
  const config = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const reporter = yield* Reporter
  const version = state.version
  const delays = config.mintRetryDelaysMs

  let result: TokenCallResult | undefined
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) {
      yield* Effect.sleep(delays[attempt - 1] ?? 0)
      // A destroy or an exchange during the wait: stop retrying. The last failure still sets the backoff below.
      if (state.version !== version) {
        break
      }
    }
    result = yield* appTokens.mint(config.shop)
    if (!retriesMint(result) || state.version !== version) {
      break
    }
  }
  if (!result) {
    return { status: 'failed' } satisfies MintResult
  }
  // A failure goes to mintFailed even if the version moved: its backoff and Retry-After hold are about Shopify, not
  // the record, and it discards a rejection for a record that changed itself.
  if (result.outcome !== 'success') {
    return yield* mintFailed(appTokens.kid, version, result, true)
  }
  if (state.version !== version) {
    return { status: 'discarded' } satisfies MintResult
  }

  yield* reportMissingExpiresIn(result)
  const token = yield* seal(result.accessToken, 'token')
  const tokenFp = yield* fingerprint(result.accessToken)
  const lifetime = validSeconds(result.expiresIn) ? result.expiresIn * SECOND : DEFAULT_EXPIRES_IN
  const obtainedAt = result.sentAt
  const expires = obtainedAt + lifetime
  const renewAfter = primaryRenewAfter(obtainedAt, expires)
  const success = result
  const committed = yield* store.critical((tx): { answer: GetSessionResult; previous: ShopRecord } | undefined => {
    const previous = tx.get()
    // A destroy (the uninstall) or an exchange landed during the mint: don't bring the record back or overwrite.
    if (!previous || state.version !== version) {
      return undefined
    }
    const next: ShopRecord = strip({
      v: 1 as const,
      shop: config.shop,
      scope: nonEmpty(success.scope) ?? previous.scope,
      token,
      tokenFp,
      expires,
      renewAfter,
      signingKid: appTokens.kid,
      pairObtainedAt: obtainedAt,
      source: 'app_token' as const,
      appTokenFps: withAppTokenFp(previous.appTokenFps, tokenFp),
    })
    tx.put(next)
    state.version++
    tx.deleteAlarm({ optional: true })
    return { answer: primaryAnswer(config.shop, next, success.accessToken), previous }
  })
  if (!committed) {
    return { status: 'discarded' } satisfies MintResult
  }
  mintSucceeded(state)
  const { previous } = committed
  // The record (and its marker) predates the mint; only the first cache after an install or a legacy row re-puts the
  // marker, in case that write was lost. Remints don't: one KV write per renewal per shop adds up.
  if (!isAppTokenCache(previous)) {
    yield* writeMarker(obtainedAt).pipe(logErrors('mint'))
  }
  // The legacy row it replaced kept its KV copy for a migration that will never run now.
  if (holdsLegacyCopy(previous)) {
    yield* deleteLegacyKeys.pipe(logErrors('mint'))
  }
  yield* reporter.log('Serving an application-only token', {
    shop: config.shop,
    op: 'mint',
    kind: 'success',
    code: 'minted',
  })
  return { status: 'success', answer: committed.answer } satisfies MintResult
})

/**
 * Evict a cached application-only token after an Admin API 401 and mint a replacement (§6.11).
 * With `failedAccessToken`, remints only if it still matches the cache (another request may have reminted).
 */
export const invalidateAndRefresh = Effect.fnUntraced(function* (
  appTokens: AppTokens['Service'],
  input: InvalidateAndRefreshInput,
) {
  const state = yield* Instance
  const store = yield* RecordStore

  // Any string counts as given, '' included: it matches no cached token, so the 401 is taken as stale.
  const failed = typeof input.failedAccessToken === 'string' ? input.failedAccessToken : undefined
  // Fingerprinted before the critical section, which holds only storage awaits.
  const failedFp = failed === undefined ? undefined : yield* fingerprint(failed)
  const marked = yield* store.critical((tx): 'none' | 'stale' | 'marked' => {
    const record = tx.get()
    if (!record) {
      return 'none'
    }
    if (failedFp !== undefined && record.tokenFp !== failedFp) {
      return 'stale'
    }
    if (isAppTokenCache(record) && !(record.tokenInvalid && record.renewAfter === 0)) {
      tx.put({ ...record, renewAfter: 0, tokenInvalid: true })
    }
    return 'marked'
  })
  // Uninstalled or never installed: minting would create a record for it.
  if (marked === 'none') {
    return NOT_INSTALLED
  }
  if (marked === 'stale') {
    return IGNORED
  }

  // getSession's holds: a rejection under this key, and the transient backoff.
  const record = yield* store.read
  const now = state.now()
  if (!record) {
    return NOT_INSTALLED
  }
  if (mintRejected(record, appTokens.kid, now)) {
    const last = state.mintFailure
    const terminal = last && (last.kind === 'terminal' || last.kind === 'configuration')
    return {
      status: 'failed',
      kind: terminal ? last.kind : 'terminal',
      code: terminal ? last.code : 'app_token_rejected',
    } satisfies InvalidateAndRefreshResult
  }
  if (state.mintBackoffUntil > now) {
    return {
      status: 'failed',
      kind: state.mintFailure?.kind ?? 'transient',
      code: state.mintFailure?.code ?? 'backoff',
    } satisfies InvalidateAndRefreshResult
  }

  const minted = yield* runPrimaryMint(appTokens)
  if (minted.status === 'success' && minted.answer?.status === 'ok') {
    return refreshed(minted.answer)
  }
  if (minted.failure) {
    return { status: 'failed', ...minted.failure } satisfies InvalidateAndRefreshResult
  }
  // Discarded (the record changed under the mint): answer from what is cached now.
  const after = yield* store.read
  if (!after) {
    return NOT_INSTALLED
  }
  const served = yield* servedPrimary(appTokens, after)
  if (served?.status === 'ok') {
    return refreshed(served)
  }
  return { status: 'failed', kind: 'transient', code: 'discarded' } satisfies InvalidateAndRefreshResult
})

/**
 * Primary mode has no chain to roll: a cache minted before `obtainedBefore`, sealed under an older keyring entry,
 * signed with another key (or none at all) is replaced by a new mint.
 */
export const rolloverPrimary = Effect.fnUntraced(function* (appTokens: AppTokens['Service'], obtainedBefore: number) {
  const state = yield* Instance
  const store = yield* RecordStore
  const keyring = yield* Keyring
  for (let round = 0; ; round++) {
    const record = yield* store.read
    if (!record) {
      return { status: 'none' } satisfies RolloverResult
    }
    if (
      isAppTokenCache(record) &&
      !record.tokenInvalid &&
      record.signingKid === appTokens.kid &&
      record.token.kid === keyring.currentKid &&
      record.pairObtainedAt >= obtainedBefore
    ) {
      return { status: 'current' } satisfies RolloverResult
    }
    // A rejection under this key is definite until the day-long recheck; a new key lifts it.
    if (record.mintRejected && mintRejected(record, appTokens.kid, state.now())) {
      return {
        status: 'needs_reauth',
        since: record.mintRejected.since,
        reason: 'app_token_rejected',
      } satisfies RolloverResult
    }
    if (round >= MAX_ROLLOVER_ROUNDS) {
      return {
        status: 'failed',
        kind: 'transient',
        code: 'busy',
        retryAt: state.now() + MIN_ALARM_DELAY,
      } satisfies RolloverResult
    }

    // The transient backoff is ignored: an operator asked.
    const minted = yield* runPrimaryMint(appTokens)
    if (minted.status === 'success') {
      return { status: 'rolled', source: 'app_token' } satisfies RolloverResult
    }
    if (minted.status === 'terminal') {
      return { status: 'rejected', reason: 'app_token_rejected' } satisfies RolloverResult
    }
    const failure = minted.failure
    if (minted.status === 'failed' && failure && failure.kind !== 'terminal') {
      return {
        status: 'failed',
        kind: failure.kind,
        code: failure.code,
        retryAt: Math.max(state.mintBackoffUntil, state.now() + MIN_ALARM_DELAY),
      } satisfies RolloverResult
    }
    // Joined a mint that was discarded, or the record changed under this one: look again.
  }
})
