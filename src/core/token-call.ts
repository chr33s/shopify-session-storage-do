// Token calls on the refresh-token chain (DESIGN.md §6.1, §6.4): one at a time per instance, recorded before they are
// sent, and their outcome applied only if the record hasn't moved on meanwhile.

import { Effect } from 'effect'

import { fingerprint } from '../services/keyring.js'
import { RecordStore } from '../services/record-store.js'
import { Reporter } from '../services/reporter.js'
import type { Report } from '../services/reporter.js'
import { ShopConfig } from '../services/shop-config.js'
import { Tokens } from '../services/tokens.js'
import type { Sealed, TokenCallResult } from '../types.js'
import {
  Instance,
  chainAlarmAt,
  deleteLegacyKeys,
  logErrors,
  open,
  reportUnreadable,
  resultContext,
  scheduleAlarm,
  seal,
  single,
  startFlight,
} from './instance.js'
import type { CallStatus } from './instance.js'
import {
  MIN_ALARM_DELAY,
  failureRecord,
  missingRefreshFailure,
  nonEmpty,
  successRecord,
  terminalRecord,
  tokenIntent,
  validSeconds,
  without,
} from './record.js'
import type { DelayMode, FailureInput, TokenIntent } from './record.js'

type Success = Extract<TokenCallResult, { outcome: 'success' }>
type Attempt = { result: TokenCallResult; alternate?: { fp: string; plain: string } }

/** Starts a token call, or joins the one in flight (the caller re-reads either way). */
export const runTokenCall = Effect.fnUntraced(function* (intent: TokenIntent, mode: DelayMode, quarantined: boolean) {
  const state = yield* Instance
  const { value, joined } = yield* single(state.flights.tokenCall, intent, tokenCall(intent, mode, quarantined))
  return joined ? ('joined' as const) : value
})

/** Starts a token call unless one is in flight, without waiting for it. */
export const startTokenCall = Effect.fnUntraced(function* (intent: TokenIntent, mode: DelayMode) {
  const state = yield* Instance
  yield* startFlight(state.flights.tokenCall, intent, tokenCall(intent, mode, false))
})

const tokenCall = Effect.fnUntraced(function* (intent: TokenIntent, mode: DelayMode, quarantined: boolean) {
  const state = yield* Instance
  const store = yield* RecordStore

  type Prepared = {
    version: number
    primary: string
    alternates: Array<{ fp: string; plain: string }>
    known: Set<string>
  }
  let prepared: Prepared | undefined
  for (let attempt = 0; attempt < 2 && !prepared; attempt++) {
    const version = state.version
    const record = yield* store.read
    if (!record || (record.needsReauth !== undefined) !== quarantined || tokenIntent(record) !== intent) {
      return 'skipped' satisfies CallStatus
    }
    const sealed = intent === 'refresh' ? record.refresh : record.token
    const primary = sealed && (yield* open(sealed, intent === 'refresh' ? 'refresh' : 'token'))
    if (primary === undefined) {
      yield* reportUnreadable
      return 'unreadable' satisfies CallStatus
    }
    const alternates: Array<{ fp: string; plain: string }> = []
    if (intent === 'refresh') {
      for (const alternate of record.alternates ?? []) {
        const plain = yield* open(alternate.refresh, 'alternate')
        if (plain !== undefined) {
          alternates.push({ fp: alternate.fp, plain })
        }
      }
    }
    if (state.version === version) {
      const known = new Set((record.alternates ?? []).map((alternate) => alternate.fp))
      prepared = { version, primary, alternates, known }
    }
  }
  if (!prepared) {
    return 'skipped' satisfies CallStatus
  }
  const { version } = prepared

  // If this instance is lost before the outcome is stored, the alarm replays the call; applying the outcome
  // reschedules it. Armed in a section of its own, before the marker: a failed alarm write must not leave a marker
  // for a call that was never sent.
  const armed = yield* store.critical(
    (tx): boolean => {
      if (!tx.get() || state.version !== version) {
        return false
      }
      const now = state.now()
      if (tx.alarmAt === null || tx.alarmAt > now + MIN_ALARM_DELAY) {
        tx.setAlarm(now + MIN_ALARM_DELAY)
      }
      return true
    },
    { alarm: true },
  )
  if (!armed) {
    return 'skipped' satisfies CallStatus
  }
  // Recorded before the call is sent, so if its outcome is never stored (the instance is replaced meanwhile),
  // readers and the alarm know Shopify may have processed it. A replaced instance's write fails here: it never sends.
  const ownMarker = yield* store.critical((tx): boolean | null => {
    const record = tx.get()
    if (!record || state.version !== version) {
      return null
    }
    // One left by an earlier lost call is older; keep it.
    if (record.attemptSince !== undefined) {
      return false
    }
    tx.put({ ...record, attemptSince: state.now() })
    return true
  })
  if (ownMarker === null) {
    return 'skipped' satisfies CallStatus
  }

  const attempts: Array<Attempt> = [{ result: yield* callShopify(intent, prepared.primary) }]
  if (intent === 'refresh' && attempts[0]?.result.outcome === 'terminal') {
    // Exchange pairs that lost a race may hold the live chain.
    for (const alternate of prepared.alternates) {
      const result = yield* callShopify('refresh', alternate.plain)
      attempts.push({ result, alternate })
      if (result.outcome === 'success') {
        break
      }
    }
  }

  const won = attempts.find((attempt) => attempt.result.outcome === 'success')
  if (won && won.result.outcome === 'success') {
    return yield* applySuccess(intent, mode, version, won.result, won.alternate, ownMarker)
  }
  return yield* applyFailures(intent, mode, version, attempts, prepared.known, ownMarker)
})

const callShopify = Effect.fnUntraced(function* (intent: TokenIntent, token: string) {
  const { shop } = yield* ShopConfig
  const tokens = yield* Tokens
  return yield* intent === 'refresh' ? tokens.refresh(shop, token) : tokens.migrate(shop, token)
})

const applySuccess = Effect.fnUntraced(function* (
  intent: TokenIntent,
  mode: DelayMode,
  version: number,
  result: Success,
  alternate: { fp: string; plain: string } | undefined,
  ownMarker: boolean,
) {
  const config = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const reporter = yield* Reporter

  const refreshToken = nonEmpty(result.refreshToken)
  // Field names only; `scope` is legitimately absent from some responses.
  const missing: Array<string> = []
  if (!validSeconds(result.expiresIn)) {
    missing.push('expires_in')
  }
  if (!refreshToken) {
    missing.push('refresh_token')
  } else if (!validSeconds(result.refreshTokenExpiresIn)) {
    missing.push('refresh_token_expires_in')
  }
  if (missing.length > 0) {
    yield* reporter.emit(`Shopify token response missing ${missing.join(', ')}`, {
      shop: config.shop,
      op: intent,
      kind: 'success',
      code: 'missing_fields',
      requestId: result.requestId,
    })
  }

  if (intent === 'migrate' && !refreshToken) {
    // The legacy token is already retired and there is no refresh token to keep; retrying the identical
    // migration returns the same pair, so treat it as an ambiguous attempt rather than strand the shop.
    const attempts: Array<Attempt> = [
      { result: { outcome: 'transient', sentAt: result.sentAt, ambiguous: true, code: 'missing_refresh_token' } },
    ]
    return yield* applyFailures(intent, mode, version, attempts, new Set(), ownMarker)
  }

  const token = yield* seal(result.accessToken, 'token')
  const tokenFp = yield* fingerprint(result.accessToken)
  let fresh: { refresh: Sealed; refreshFp: string } | undefined
  if (refreshToken) {
    fresh = { refresh: yield* seal(refreshToken, 'refresh'), refreshFp: yield* fingerprint(refreshToken) }
  } else if (alternate) {
    fresh = { refresh: yield* seal(alternate.plain, 'refresh'), refreshFp: alternate.fp }
  }

  const applied = yield* store.critical((tx): boolean => {
    const record = tx.get()
    if (!record || state.version !== version) {
      return false
    }
    const now = state.now()
    // Without a new refresh token the presented one stays current (same version, so same token).
    const refresh =
      fresh ??
      (record.refresh && record.refreshFp ? { refresh: record.refresh, refreshFp: record.refreshFp } : undefined)
    if (!refresh) {
      return false
    }
    let next = successRecord(
      record,
      {
        intent,
        token,
        tokenFp,
        expiresIn: result.expiresIn,
        scope: result.scope,
        refresh: refresh.refresh,
        refreshFp: refresh.refreshFp,
        refreshExpiresIn: result.refreshTokenExpiresIn,
        keptRefreshExpires: !refreshToken && !alternate ? record.refreshExpires : undefined,
      },
      now,
    )
    if (!refreshToken) {
      next = missingRefreshFailure(next, record.failures, result.sentAt, now, config.credFp, record.attemptSince)
    }
    tx.put(next)
    state.version++
    scheduleAlarm(tx, chainAlarmAt(config, state, next, false))
    return true
  })
  if (!applied) {
    return 'discarded' satisfies CallStatus
  }
  if (intent === 'migrate') {
    yield* deleteLegacyKeys.pipe(logErrors('migrate'))
  }
  return 'success' satisfies CallStatus
})

const applyFailures = Effect.fnUntraced(function* (
  intent: TokenIntent,
  mode: DelayMode,
  version: number,
  attempts: Array<Attempt>,
  known: Set<string>,
  ownMarker: boolean,
) {
  const config = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const reporter = yield* Reporter

  const nonTerminal = attempts.filter((attempt) => attempt.result.outcome !== 'terminal')
  const firstAmbiguous = attempts.find((a) => a.result.outcome !== 'success' && a.result.ambiguous)
  const primary = attempts[0]?.result

  const reports: Array<Report> = []
  const status = yield* store.critical((tx): CallStatus => {
    const stored = tx.get()
    if (!stored || state.version !== version) {
      return 'discarded'
    }
    const now = state.now()
    // This call's marker goes with its outcome, unless Shopify may have processed one of its attempts. One left by
    // an earlier lost call stays until a success.
    const record = ownMarker && !firstAmbiguous ? without(stored, 'attemptSince') : stored
    const untried = (record.alternates ?? []).some((alternate) => !known.has(alternate.fp))

    let failure: FailureInput | undefined
    let source: TokenCallResult | undefined
    if (nonTerminal.length > 0) {
      // Success needs one live chain; anything short of all-terminal leaves the chain unproven dead.
      const chosen =
        nonTerminal.find(
          (a) => a.result.outcome === 'transient' || (a.result.outcome !== 'success' && a.result.ambiguous),
        ) ?? nonTerminal[0]
      source = chosen?.result
      if (source && source.outcome !== 'success') {
        failure = {
          kind: source.outcome === 'terminal' || source.ambiguous ? 'transient' : source.outcome,
          code: source.code,
          ambiguousSince: firstAmbiguous?.result.sentAt,
          retryAfterMs: source.retryAfterMs,
        }
      }
    } else if (intent === 'refresh' && untried) {
      // Alternates filed while the call was out have not been presented yet.
      failure = { kind: 'transient', code: 'untried_alternates' }
      source = primary
    }

    if (failure) {
      const { record: next, report } = failureRecord(record, failure, now, mode, config.credFp)
      tx.put(next)
      scheduleAlarm(tx, chainAlarmAt(config, state, next, false))
      const context = resultContext(config.shop, intent, failure.kind, failure.code, source, next.failures?.count)
      reports.push({ level: report ? 'emit' : 'log', message: 'Shopify token call failed', context })
      return 'failed'
    }

    const next = terminalRecord(record, intent, now, config.credFp)
    tx.put(next)
    scheduleAlarm(tx, chainAlarmAt(config, state, next, false))
    const context = resultContext(
      config.shop,
      intent,
      'terminal',
      primary && primary.outcome !== 'success' ? primary.code : 'terminal',
      primary,
    )
    // An uninstall deletes the record first, so a rejected refresh chain is unexpected; a rejected legacy
    // token is an ordinary migration outcome.
    reports.push(
      intent === 'refresh'
        ? { level: 'emit', message: 'Shopify rejected every refresh token', context }
        : { level: 'log', message: 'Shopify rejected the legacy token', context },
    )
    return 'terminal'
  })
  yield* reporter.publish(reports)
  // A rejected legacy token's KV copy is useless, and would keep the backfill from finishing.
  if (status === 'terminal' && intent === 'migrate') {
    yield* deleteLegacyKeys.pipe(logErrors('migrate'))
  }
  return status
})
