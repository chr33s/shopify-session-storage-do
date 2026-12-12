// Lazy import of a `KVSessionStorage` session on first use (DESIGN.md §6.6).

import { Cause, Effect } from 'effect'

import { causeOf } from '../errors.js'
import { fingerprint } from '../services/keyring.js'
import { LegacyStore } from '../services/kv.js'
import { RecordStore } from '../services/record-store.js'
import { Reporter } from '../services/reporter.js'
import { ShopConfig } from '../services/shop-config.js'
import type { ImportLegacyResult, ShopRecord } from '../types.js'
import {
  Instance,
  chainAlarmAt,
  catchUnlessInterrupted,
  deleteLegacyKeys,
  errorName,
  logErrors,
  scheduleAlarm,
  seal,
  sealToken,
  single,
  writeMarker,
} from './instance.js'
import { holdsLegacyCopy, importedRecord, planImport } from './record.js'

/** The sealed copies of the legacy session's tokens an import stores. */
type ImportSealed = Parameters<typeof importedRecord>[3]

type ImportOutcome = { result: ImportLegacyResult; deleteKeys: boolean; created?: ShopRecord }

/** One import at a time; callers that arrive meanwhile share its result. */
export const importLegacy = Effect.gen(function* () {
  const state = yield* Instance
  const { value } = yield* single(
    state.flights.importing,
    // Its callers report a failed import themselves.
    undefined,
    runImport,
  )
  return value
})

/** Imports for a caller that found no record; `false` (reported once) if the import failed. */
export const importForCaller = importLegacy.pipe(
  Effect.as(true),
  catchUnlessInterrupted((cause) =>
    Effect.gen(function* () {
      const reporter = yield* Reporter
      const code = errorName(causeOf(Cause.squash(cause)))
      yield* reporter.reportOnce('import', 'error', code, 'Legacy session import failed')
      return false
    }),
  ),
)

const runImport = Effect.gen(function* () {
  const config = yield* ShopConfig
  const state = yield* Instance
  const store = yield* RecordStore
  const reporter = yield* Reporter
  const legacy = yield* LegacyStore
  if (!(yield* legacy.enabled)) {
    return { status: 'none' } satisfies ImportLegacyResult
  }
  const shop = config.shop
  const version = state.version

  const parsed = yield* legacy.read

  const plan = parsed.kind === 'session' ? planImport(parsed.session, state.now()) : undefined
  const sealed: ImportSealed = {}
  if (parsed.kind === 'session' && plan && plan.kind !== 'unusable') {
    const { accessToken, refreshToken } = parsed.session
    if (accessToken && (plan.kind === 'legacy' || plan.token)) {
      Object.assign(sealed, yield* sealToken(accessToken))
    }
    if (refreshToken && plan.kind === 'expiring' && plan.refresh) {
      sealed.refresh = yield* seal(refreshToken, 'refresh')
      sealed.refreshFp = yield* fingerprint(refreshToken)
    }
  }

  const outcome = yield* store.critical((tx): ImportOutcome => {
    const record = tx.get()
    if (record) {
      return { result: { status: 'already_present' }, deleteKeys: !holdsLegacyCopy(record) }
    }
    // A destroy or an exchange happened while KV was read.
    if (state.version !== version) {
      return { result: { status: 'none' }, deleteKeys: false }
    }
    if (parsed.kind === 'absent') {
      return { result: { status: 'none' }, deleteKeys: false }
    }
    if (parsed.kind === 'invalid') {
      return { result: { status: 'invalid' }, deleteKeys: true }
    }
    if (!plan || plan.kind === 'unusable') {
      return { result: { status: 'none' }, deleteKeys: true }
    }
    const next = importedRecord(shop, plan, parsed.session, sealed, state.now())
    tx.put(next)
    state.version++
    scheduleAlarm(tx, chainAlarmAt(config, state, next, false))
    // A legacy record keeps its KV copy until the migration retires the token.
    return { result: { status: 'imported' }, deleteKeys: plan.kind !== 'legacy', created: next }
  })

  if (parsed.kind === 'invalid') {
    yield* reporter.log('Legacy session unreadable', { shop, op: 'import', kind: 'invalid', code: parsed.code })
  }
  if (outcome.created) {
    yield* writeMarker(outcome.created.pairObtainedAt).pipe(logErrors('import'))
  }
  if (outcome.deleteKeys) {
    yield* deleteLegacyKeys.pipe(logErrors('import'))
  }
  return outcome.result
})
