// Uninstall (DESIGN.md §6.7), operator rollovers (§6.9) and the non-secret status.

import { Effect, Option } from 'effect'

import { Keyring } from '../services/keyring.js'
import { Registry } from '../services/kv.js'
import { RecordStore } from '../services/record-store.js'
import { ShopConfig } from '../services/shop-config.js'
import type { DestroyInput, DestroyResult, RolloverInput, RolloverResult, ShopSessionStatus } from '../types.js'
import { Instance, appTokensFor, deleteLegacyKeys, load, logErrors, writeMarker } from './instance.js'
import { rolloverPrimary } from './primary.js'
import {
  MAX_ROLLOVER_ROUNDS,
  MIN_ALARM_DELAY,
  attemptOutstanding,
  describeRecord,
  isCurrentPair,
  keptNewerInstall,
  tokenIntent,
} from './record.js'
import { runTokenCall } from './token-call.js'

export const destroy = Effect.fnUntraced(function* (input: DestroyInput) {
  const state = yield* Instance
  const store = yield* RecordStore
  const registry = yield* Registry
  const { uninstalledAt } = input
  // `peek`: a record that doesn't match its schema can't be shown to be a newer install, and must not block the uninstall.
  if (keptNewerInstall(yield* store.peek, uninstalledAt)) {
    return { status: 'kept_newer_install' } satisfies DestroyResult
  }

  // KV first: a leftover legacy copy would be imported again after the record is gone, and a marker whose delete
  // failed after the record was gone would never be retried.
  yield* Effect.all([deleteLegacyKeys, registry.deleteMarker], { concurrency: 'unbounded', discard: true })

  const deleted = yield* store.critical((tx) => {
    const record = tx.peek()
    // A reinstall may have landed while KV was cleaned up.
    if (record && keptNewerInstall(record, uninstalledAt)) {
      return false
    }
    tx.deleteAll()
    tx.deleteAlarm()
    state.version++
    return true
  })
  if (!deleted) {
    const record = yield* store.peek
    if (record) {
      yield* writeMarker(record.pairObtainedAt)
    }
    return { status: 'kept_newer_install' } satisfies DestroyResult
  }
  // Again once the record is gone, so a marker written by a creation racing this can't outlive it.
  yield* registry.deleteMarker.pipe(logErrors('destroy'))
  return { status: 'deleted' } satisfies DestroyResult
})

/** Replaces the shop's credentials now unless they were obtained at or after `obtainedBefore`. Waits for the call. */
export const rollover = Effect.fnUntraced(function* (input: RolloverInput) {
  const config = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const { obtainedBefore } = input
  if (typeof obtainedBefore !== 'number' || !Number.isFinite(obtainedBefore)) {
    return yield* Effect.die(new TypeError('rollover: obtainedBefore must be a finite number'))
  }
  const { appTokens, primary } = yield* appTokensFor
  if (primary && Option.isSome(appTokens)) {
    return yield* rolloverPrimary(appTokens.value, obtainedBefore)
  }
  for (let round = 0; ; round++) {
    const view = yield* load
    const record = view.record
    if (!record) {
      return { status: 'none' } satisfies RolloverResult
    }
    if (view.unreadable) {
      return { status: 'skipped', reason: 'unreadable' } satisfies RolloverResult
    }
    const quarantine = record.needsReauth
    const intent = tokenIntent(record)
    if (quarantine) {
      // A rejection is definite: only changed credentials make the chain worth another try (§6.2).
      if (!intent || quarantine.credFp === config.credFp) {
        return { status: 'needs_reauth', since: quarantine.since, reason: quarantine.reason } satisfies RolloverResult
      }
    } else if (isCurrentPair(record, obtainedBefore)) {
      return { status: 'current' } satisfies RolloverResult
    } else if (intent === 'migrate' && !config.migrateLegacy() && !attemptOutstanding(record)) {
      // The switch gates migrations however they are started; finishing one Shopify may have processed doesn't count.
      return { status: 'skipped', reason: 'migration_off' } satisfies RolloverResult
    }
    if (!intent) {
      return { status: 'skipped', reason: 'no_refresh_token' } satisfies RolloverResult
    }
    if (round >= MAX_ROLLOVER_ROUNDS) {
      return {
        status: 'failed',
        kind: 'transient',
        code: 'busy',
        retryAt: state.now() + MIN_ALARM_DELAY,
      } satisfies RolloverResult
    }

    // Backoff is ignored: an operator asked. Failures still back off on the alarm schedule, so the alarm retries.
    const status = yield* runTokenCall(intent, 'alarm', quarantine !== undefined)
    if (status === 'success') {
      return { status: 'rolled', source: intent } satisfies RolloverResult
    }
    if (status === 'unreadable') {
      return { status: 'skipped', reason: 'unreadable' } satisfies RolloverResult
    }
    if (status === 'terminal' || status === 'failed') {
      const after = yield* store.read
      if (status === 'terminal' && after?.needsReauth) {
        return { status: 'rejected', reason: after.needsReauth.reason } satisfies RolloverResult
      }
      const failures = after?.failures
      if (status === 'failed' && failures) {
        return {
          status: 'failed',
          kind: failures.kind,
          code: failures.code,
          retryAt: failures.retryAt,
        } satisfies RolloverResult
      }
    }
    // Joined another call, or the record changed under this one (an exchange, a destroy): look again.
  }
})

export const describe = Effect.gen(function* () {
  const config = yield* ShopConfig
  const store = yield* RecordStore
  const keyring = yield* Keyring
  const view = yield* load
  const nextAlarm = view.record ? yield* store.alarm : null
  return {
    ...describeRecord(config.shop, view.record, nextAlarm, view.unreadable),
    keyring: { kids: [...keyring.kids] },
    credentials: { credFp: config.credFp },
  } satisfies ShopSessionStatus
})
