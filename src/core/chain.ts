// The refresh-token chain's answer to `getSession` (DESIGN.md §6.2).

import { Effect } from 'effect'

import { fingerprint } from '../services/keyring.js'
import { LegacyStore } from '../services/kv.js'
import { ShopConfig } from '../services/shop-config.js'
import type { GetSessionResult, ShopRecord } from '../types.js'
import { Instance, ensureAlarm, load, running, waitBounded } from './instance.js'
import type { Budget } from './instance.js'
import { importForCaller } from './legacy-import.js'
import { decideGet, isLegacy, strip } from './record.js'
import { runTokenCall, startTokenCall } from './token-call.js'

/** `record` is absent for `none` and `import_failed`. */
export type ChainAnswer = { answer: GetSessionResult; record?: ShopRecord; version: number }

export const chainSession = Effect.fnUntraced(function* (minValidity: number, budget: Budget) {
  const config = yield* ShopConfig
  const state = yield* Instance
  const legacy = yield* LegacyStore

  let view = yield* load
  if (!view.record && (yield* legacy.enabled)) {
    const imported = yield* importForCaller
    view = yield* load
    // Without the legacy copy a new install can't be told from a shop not imported yet. Answering tokenless lets
    // admin requests exchange and background work retry, where an error would fail them all.
    if (!view.record && !imported) {
      return { answer: { status: 'tokenless', reason: 'import_failed' }, version: view.version } satisfies ChainAnswer
    }
  }

  let attempted = false
  for (;;) {
    const { record, token, unreadable } = view
    if (!record) {
      return { answer: { status: 'none' }, version: view.version } satisfies ChainAnswer
    }
    const decision = decideGet(record, {
      now: state.now(),
      minValidity,
      credFp: config.credFp,
      legacyCutoff: config.legacyCutoff,
      unreadable,
      hasToken: token !== undefined,
      inflight: running(state.flights.tokenCall) !== undefined,
      attempted,
    })

    if (decision.kind === 'call') {
      attempted = true
      yield* waitBounded(runTokenCall(decision.intent, 'interactive', decision.quarantined), budget)
      view = yield* load
      continue
    }

    let answer: GetSessionResult
    if (decision.kind === 'serve' && token !== undefined) {
      if (decision.background) {
        // Off the request path: the answer doesn't wait for it.
        yield* startTokenCall('refresh', 'interactive')
      }
      answer = {
        status: 'ok',
        session: strip({
          shop: config.shop,
          scope: record.scope,
          accessToken: token,
          expires: isLegacy(record) ? undefined : record.expires,
        }),
        tokenFp: record.tokenFp ?? (yield* fingerprint(token)),
      }
    } else if (decision.kind === 'needs_reauth') {
      answer = { status: 'needs_reauth', since: decision.since, reason: decision.reason }
    } else {
      answer = strip({
        status: 'tokenless',
        reason: decision.kind === 'tokenless' ? decision.reason : 'token_endpoint',
        scope: record.scope,
        expires: record.expires,
        retryAfterMs: decision.kind === 'tokenless' ? decision.retryAfterMs : undefined,
      })
    }
    yield* ensureAlarm(view)
    return { answer, record, version: view.version } satisfies ChainAnswer
  }
})
