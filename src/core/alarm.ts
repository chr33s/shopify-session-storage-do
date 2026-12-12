// The alarm (DESIGN.md §6.5): keeps the chain alive, migrates legacy tokens, garbage-collects quarantined shops and
// re-puts the registry marker. It never throws unless it cannot re-arm itself.

import { Cause, Effect } from 'effect'

import { causeOf } from '../errors.js'
import { Registry } from '../services/kv.js'
import { RecordStore } from '../services/record-store.js'
import { Reporter } from '../services/reporter.js'
import type { Report } from '../services/reporter.js'
import { ShopConfig } from '../services/shop-config.js'
import type { AlarmErrors, ReportContext, ShopRecord } from '../types.js'
import {
  Instance,
  appTokensFor,
  chainAlarmAt,
  deleteLegacyKeys,
  errorName,
  load,
  logErrors,
  scheduleAlarm,
  scheduleCacheAlarm,
  scheduleOptions,
} from './instance.js'
import {
  HOUR,
  QUARANTINE_GC,
  alarmAction,
  alarmErrorDelay,
  cacheQuarantineSince,
  holdsLegacyCopy,
  strip,
} from './record.js'
import { runTokenCall } from './token-call.js'

export const alarm = Effect.gen(function* () {
  const state = yield* Instance
  const store = yield* RecordStore
  yield* runAlarm.pipe(
    Effect.andThen(
      Effect.gen(function* () {
        // A successful run ends the error episode.
        if ((yield* store.readErrors) !== undefined) {
          yield* store.writeErrors(undefined)
        }
        state.alarmErrors = undefined
      }),
    ),
    Effect.catchCause((cause) => alarmFailed(causeOf(Cause.squash(cause)))),
  )
})

/** Re-arms with the error backoff and reports at most hourly. */
const alarmFailed = Effect.fnUntraced(function* (error: unknown) {
  const { shop } = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const reporter = yield* Reporter
  const now = state.now()
  // Kept in storage: the object is usually evicted between alarms, which would reset a count kept in memory.
  const previous = yield* store.readErrors.pipe(Effect.orElseSucceed(() => state.alarmErrors))
  const lastReport = previous?.reportedAt
  const report = lastReport === undefined || now - lastReport >= HOUR
  const errors: AlarmErrors = strip({ count: (previous?.count ?? 0) + 1, reportedAt: report ? now : lastReport })
  state.alarmErrors = errors
  const context: ReportContext = { shop, op: 'alarm', kind: 'error', code: errorName(error), count: errors.count }
  if (report) {
    yield* reporter.emit('Alarm run failed', context)
  } else {
    yield* reporter.log('Alarm run failed', context)
  }
  const reports: Array<Report> = []
  yield* store.critical((tx) => {
    // A destroy that landed during the run leaves nothing to re-arm. If storage is what failed, re-arm anyway.
    let exists = true
    try {
      exists = tx.get() !== undefined
    } catch {
      // Storage is what failed: re-arm anyway.
    }
    if (!exists) {
      return
    }
    try {
      tx.writeErrors(errors)
    } catch (writeError) {
      reports.push({
        level: 'log',
        message: 'Alarm error state not saved',
        context: { ...context, code: errorName(writeError) },
      })
    }
    tx.setAlarm(now + alarmErrorDelay(errors.count))
  })
  yield* reporter.publish(reports)
})

const runAlarm = Effect.gen(function* () {
  const config = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const registry = yield* Registry
  const view = yield* load
  const record = view.record
  if (!record) {
    return
  }
  // Application-only primary caches have no refresh chain; the next loadSession remints. What they keep is the
  // quarantine GC: a shop whose mints are refused (or left quarantined by chain mode) for 90 days is wiped.
  const { primary } = yield* appTokensFor
  if (primary || record.source === 'app_token') {
    const since = cacheQuarantineSince(record, primary)
    if (since !== undefined && state.now() >= since + QUARANTINE_GC) {
      if (yield* wipeQuarantined((current) => cacheQuarantineSince(current, primary) === since)) {
        return
      }
    }
    if (!holdsLegacyCopy(record)) {
      yield* deleteLegacyKeys
    }
    yield* registry.putMarker(record.pairObtainedAt)
    // The KV awaits let a destroy in: a marker for a record that is gone is taken back.
    const gone = yield* store.critical((tx) => {
      const current = tx.get()
      if (!current) {
        return true
      }
      scheduleCacheAlarm(tx, state, current, primary)
      return false
    })
    if (gone) {
      yield* registry.deleteMarker
    }
    return
  }
  const action = alarmAction(record, scheduleOptions(config, state, view.unreadable))
  if (action === 'wipe' && record.needsReauth) {
    const since = record.needsReauth.since
    if (yield* wipeQuarantined((current) => current.needsReauth?.since === since)) {
      return
    }
  } else if (action === 'migrate' || action === 'refresh') {
    yield* runTokenCall(action, 'alarm', false)
  }

  const after = yield* load
  if (!after.record) {
    return
  }
  if (!holdsLegacyCopy(after.record)) {
    yield* deleteLegacyKeys
  }
  yield* registry.putMarker(after.record.pairObtainedAt)
  // The KV awaits let a destroy or a token replacement in: re-arm from the record as it is now.
  const gone = yield* store.critical((tx) => {
    const current = tx.get()
    if (!current) {
      return true
    }
    // A token replacement since `after` was read set its own alarm.
    if (state.version === after.version) {
      scheduleAlarm(tx, chainAlarmAt(config, state, current, after.unreadable))
    }
    return false
  })
  if (gone) {
    yield* registry.deleteMarker
  }
})

/** The 90-day quarantine GC: like destroy, but only if `expired` still holds for the record (the same quarantine). */
const wipeQuarantined = Effect.fnUntraced(function* (expired: (record: ShopRecord) => boolean) {
  const state = yield* Instance
  const store = yield* RecordStore
  const registry = yield* Registry
  // The marker too, while the record still exists: if a delete fails the wipe aborts and the alarm retries it.
  yield* Effect.all([deleteLegacyKeys, registry.deleteMarker], { concurrency: 'unbounded', discard: true })
  const wiped = yield* store.critical((tx) => {
    const record = tx.get()
    if (!record || !expired(record)) {
      return false
    }
    tx.deleteAll()
    tx.deleteAlarm()
    state.version++
    return true
  })
  // Again afterwards, for a marker a racing creation wrote in between (see writeMarker).
  if (wiped) {
    yield* registry.deleteMarker.pipe(logErrors('alarm'))
  }
  return wiped
})
