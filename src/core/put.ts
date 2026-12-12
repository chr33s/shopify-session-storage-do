// Library writes (`storeSession`) and 401 reports (DESIGN.md §6.3, §6.11).

import { Effect } from 'effect'

import { fingerprint } from '../services/keyring.js'
import { RecordStore } from '../services/record-store.js'
import { Reporter } from '../services/reporter.js'
import type { Report } from '../services/reporter.js'
import { ShopConfig } from '../services/shop-config.js'
import { canonicalShop } from '../shop.js'
import type {
  PutSessionInput,
  PutSessionResult,
  ReportUnauthorizedInput,
  ReportUnauthorizedResult,
  SessionParams,
  ShopRecord,
} from '../types.js'
import { dropFallback } from './fallback.js'
import {
  Instance,
  appTokensFor,
  chainAlarmAt,
  logErrors,
  mergeScope,
  open,
  reportUnreadable,
  scheduleAlarm,
  seal,
  sealToken,
  writeMarker,
} from './instance.js'
import { putPrimary } from './primary.js'
import {
  DEFAULT_REFRESH_EXPIRES_IN,
  IGNORED,
  MERGED,
  acceptsLegacyExchange,
  acceptsNoRefreshExchange,
  decideExchange,
  exchangeRecord,
  finiteNumber,
  isAppToken,
  isAppTokenCache,
  isLegacy,
  mergeAlternates,
  nonEmpty,
  strip,
  withAlternate,
} from './record.js'
import type { Alternate, IncomingPair } from './record.js'

const MAX_SETTLE_ATTEMPTS = 5

type PutKind = 'exchange' | 'legacy' | 'no_refresh'
type PutOutcome = { result: PutSessionResult; created?: ShopRecord; dropped?: number }
type Probe = { unreadable: boolean; displaced?: Alternate }

export const putSession = Effect.fnUntraced(function* (input: PutSessionInput) {
  const config = yield* ShopConfig
  const state = yield* Instance
  const reporter = yield* Reporter
  const session = input.session
  if (session.isOnline) {
    return yield* Effect.die(new TypeError('Online sessions are not supported'))
  }
  if (canonicalShop(session.shop, { allowMyshopifyIo: true }) !== config.shop) {
    return yield* Effect.die(new TypeError('Session shop does not match this object'))
  }
  if ((yield* appTokensFor).primary) {
    return yield* putPrimary(input)
  }
  if (input.issued) {
    return yield* putIssued(input.issued.tokenFp, session)
  }

  const accessToken = nonEmpty(session.accessToken)
  if (!accessToken) {
    return IGNORED
  }
  const refreshToken = nonEmpty(session.refreshToken)
  const expires = finiteNumber(session.expires)
  const now = state.now()

  if (!refreshToken && expires === undefined) {
    if (now >= config.legacyCutoff) {
      yield* reporter.reportOnce(
        'put',
        'legacy_exchange',
        'after_cutoff',
        'Non-expiring token exchange after the cutoff',
      )
      return IGNORED
    }
    return yield* putLibrary('legacy', { scope: session.scope, ...(yield* sealToken(accessToken)) })
  }

  const pair: IncomingPair = {
    scope: session.scope,
    ...(yield* sealToken(accessToken)),
    // Without an expiry the pair's age is unknown; treat it as due for a refresh.
    expires: expires ?? now,
  }
  if (!refreshToken) {
    return yield* putLibrary('no_refresh', pair)
  }

  const refreshFp = yield* fingerprint(refreshToken)
  pair.refresh = yield* seal(refreshToken, 'refresh')
  pair.refreshFp = refreshFp
  pair.refreshExpires = finiteNumber(session.refreshTokenExpires) ?? now + DEFAULT_REFRESH_EXPIRES_IN
  const asAlternate: Alternate = {
    refresh: yield* seal(refreshToken, 'alternate'),
    fp: refreshFp,
    expires: pair.expires,
  }
  return yield* putLibrary('exchange', pair, asAlternate)
})

const putIssued = Effect.fnUntraced(function* (tokenFp: string, session: SessionParams) {
  const state = yield* Instance
  const store = yield* RecordStore
  return yield* store.critical((tx): PutSessionResult => {
    const record = tx.get()
    if (record && isAppToken(record, tokenFp)) {
      // An app token written back: never stored as the chain. Without its token (invalidateAccessToken after a 401)
      // the current one is dropped, as reportUnauthorized does; one cached by primary mode is marked invalid.
      if (!nonEmpty(session.accessToken)) {
        if (record.tokenFp === tokenFp) {
          if (!record.tokenInvalid) {
            tx.put({ ...record, tokenInvalid: true })
          }
        } else {
          dropFallback(tx, state, record, tokenFp)
        }
      }
      return MERGED
    }
    if (!record || record.tokenFp !== tokenFp) {
      return IGNORED
    }
    if (!nonEmpty(session.accessToken)) {
      // invalidateAccessToken after an Admin API 401 on a token this object issued.
      if (!record.tokenInvalid) {
        tx.put({ ...record, tokenInvalid: true })
      }
      return MERGED
    }
    mergeScope(tx, record, session.scope)
    return MERGED
  })
})

const putLibrary = Effect.fnUntraced(function* (kind: PutKind, pair: IncomingPair, asAlternate?: Alternate) {
  const config = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const reporter = yield* Reporter
  const incoming = { refreshFp: pair.refreshFp ?? '', expires: pair.expires ?? -Infinity }
  for (let attempt = 1; ; attempt++) {
    const version = state.version
    const pre = yield* store.read
    const wantDisplaced =
      kind === 'exchange' &&
      decideExchange(pre, incoming, false) === 'displace' &&
      pre?.refreshFp !== undefined &&
      state.lastExchanged?.fp !== pre.refreshFp
    const probed = yield* probe(pre, wantDisplaced)
    const last = attempt >= MAX_SETTLE_ATTEMPTS
    const reports: Array<Report> = []
    const once = (kind: string, code: string, message: string) =>
      reports.push({ level: 'once', message, context: { shop: config.shop, op: 'put', kind, code } })

    const outcome = yield* store.critical((tx): PutOutcome | null => {
      const record = tx.get()
      // The probe describes the record it read. A record replaced since then was written by this instance, which
      // stores only values it sealed or opened, so it is readable.
      const unreadable = state.version === version && probed.unreadable
      const now = state.now()
      const file = (target: ShopRecord, alternate: Alternate): PutOutcome => {
        const filed = withAlternate(target, alternate)
        tx.put(filed.record)
        return { result: MERGED, dropped: filed.dropped }
      }

      if (record && record.tokenFp === pair.tokenFp) {
        // An untagged copy of the stored token (an exchange always mints a new one): nothing to replace.
        mergeScope(tx, record, pair.scope)
        return { result: MERGED }
      }
      // An untagged copy of an app token: it must never become the chain, or the library would be served it.
      if (isAppToken(record, pair.tokenFp)) {
        return { result: MERGED }
      }

      let next: ShopRecord
      let dropped = 0
      if (kind === 'exchange') {
        const decision = decideExchange(record, incoming, unreadable)
        if (decision === 'duplicate' && record) {
          mergeScope(tx, record, pair.scope)
          return { result: MERGED }
        }
        if (decision === 'duplicate_alternate') {
          return { result: MERGED }
        }
        if (decision === 'file' && record && asAlternate) {
          return file(record, asAlternate)
        }
        if (decision === 'displace') {
          // Filing the current refresh token as an alternate takes a copy sealed for that field.
          const displaced = [probed.displaced, state.lastExchanged].find(
            (alternate) => alternate !== undefined && alternate.fp === record?.refreshFp,
          )
          if (record?.refresh && !displaced) {
            if (!last) {
              return null
            }
            // Out of attempts: keep the incoming refresh token as an alternate rather than lose it.
            if (asAlternate) {
              return file(record, asAlternate)
            }
          }
          const merged = mergeAlternates(displaced ? [displaced] : [], record?.alternates, pair.refreshFp)
          next = exchangeRecord(config.shop, record, pair, now, merged.alternates)
          dropped = merged.dropped
        } else {
          next = exchangeRecord(config.shop, record, pair, now)
        }
      } else if (kind === 'legacy') {
        if (!acceptsLegacyExchange(record, unreadable)) {
          once('legacy_exchange', 'ignored', 'Non-expiring token exchange over an expiring record')
          return { result: IGNORED }
        }
        next = exchangeRecord(config.shop, record, pair, now)
        once('legacy_exchange', 'accepted', 'Stored a non-expiring token from a library exchange')
      } else {
        if (!acceptsNoRefreshExchange(record, incoming.expires, unreadable)) {
          return { result: IGNORED }
        }
        // That exchange retired every other refresh token for the shop.
        next = exchangeRecord(config.shop, record, pair, now)
        once('exchange', 'missing_refresh_token', 'Library exchange returned no refresh token')
      }

      tx.put(next)
      state.version++
      if (kind === 'exchange') {
        state.lastExchanged = asAlternate
      }
      scheduleAlarm(tx, chainAlarmAt(config, state, next, false))
      return { result: { status: 'stored' }, created: record ? undefined : next, dropped }
    })

    yield* reporter.publish(reports)
    if (!outcome) {
      continue
    }
    if (outcome.dropped) {
      yield* reporter.emit('Dropped alternate refresh tokens over the cap', {
        shop: config.shop,
        op: 'put',
        kind: 'alternates',
        code: 'cap_exceeded',
        count: outcome.dropped,
      })
    }
    if (outcome.created) {
      yield* writeMarker(outcome.created.pairObtainedAt).pipe(logErrors('put'))
    }
    return outcome.result
  }
})

/** What the critical section needs to know about `record` that takes crypto to find out. */
const probe = Effect.fnUntraced(function* (record: ShopRecord | undefined, wantDisplaced: boolean) {
  if (!record || isLegacy(record) || record.needsReauth) {
    return { unreadable: false } satisfies Probe
  }
  const token = record.token ? yield* open(record.token, 'token') : null
  const refresh = record.refresh ? yield* open(record.refresh, 'refresh') : null
  if (token === undefined || refresh === undefined) {
    yield* reportUnreadable
    return { unreadable: true } satisfies Probe
  }
  if (!wantDisplaced || refresh === null || record.refreshFp === undefined) {
    return { unreadable: false } satisfies Probe
  }
  const displaced = strip({
    refresh: yield* seal(refresh, 'alternate'),
    fp: record.refreshFp,
    expires: record.expires,
  })
  return { unreadable: false, displaced } satisfies Probe
})

export const reportUnauthorized = Effect.fnUntraced(function* (input: ReportUnauthorizedInput) {
  const state = yield* Instance
  const store = yield* RecordStore
  const { primary } = yield* appTokensFor
  return yield* store.critical((tx): ReportUnauthorizedResult => {
    const record = tx.get()
    if (primary && isAppTokenCache(record) && record.tokenFp === input.tokenFp) {
      // Force the next load to remint; keep the ciphertext so a racing remint can still verify the failed token.
      tx.put({ ...record, renewAfter: 0, tokenInvalid: true })
      return { status: 'marked' }
    }
    if (record?.fallback && record.fallback.tokenFp === input.tokenFp) {
      // A revoked signing key or an uninstall: drop it; an app caller remints after the backoff.
      dropFallback(tx, state, record, input.tokenFp)
      return { status: 'marked' }
    }
    if (!record || !record.tokenFp || record.tokenFp !== input.tokenFp) {
      return { status: 'ignored_stale' }
    }
    if (!record.tokenInvalid) {
      tx.put({ ...record, tokenInvalid: true })
    }
    return { status: 'marked' }
  })
})
