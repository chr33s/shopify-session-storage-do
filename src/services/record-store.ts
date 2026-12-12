// The shop's record and alarm in Durable Object storage, and the critical sections over them (DESIGN.md §5).
//
// A critical section is `read → decide → put` with nothing that could let another event in. Here that holds by
// construction: the section is a plain synchronous function run inside `transactionSync` over the synchronous KV API
// (SQLite-backed objects), so it can't await anything — not crypto, not a token call, not even an Effect step, whose
// scheduler may yield with a timer. Alarm changes the section asks for (an async-only API) run right after it, in the
// same native async function, so every await between the lock and its release is a storage await.

import { Context, Effect, Layer, Schema, Semaphore } from 'effect'

import { StorageError } from '../errors.js'
import { AlarmErrors as AlarmErrorsSchema, ShopRecord as ShopRecordSchema } from '../schema.js'
import type { AlarmErrors, ShopRecord } from '../types.js'

export const RECORD_KEY = 'record'
/** The alarm handler's consecutive failures (`AlarmErrors`), present only while it fails. */
export const ALARM_ERROR_KEY = 'alarm-error'

/** The parts of `DurableObjectStorage` the object uses; `ctx.storage` satisfies it on a SQLite-backed object. */
export interface StoragePort {
  readonly kv: {
    // oxlint-disable-next-line quality/no-unknown-returns -- stored values are checked against their Schema on read
    get(key: string): unknown
    put(key: string, value: unknown): void
    delete(key: string): boolean
  }
  transactionSync<T>(closure: () => T): T
  deleteAll(): Promise<void>
  getAlarm(): Promise<number | null>
  setAlarm(scheduledTime: number): Promise<void>
  deleteAlarm(): Promise<void>
}

/** What a critical section can do: synchronous reads and writes, and alarm changes queued for after it. */
export interface CriticalTx {
  /** The alarm as read inside the lock just before the section; only with `{ alarm: true }`. */
  readonly alarmAt: number | null
  get(): ShopRecord | undefined
  /** As `get`, but a stored value that doesn't match the schema reads as no record instead of failing (destroy). */
  peek(): ShopRecord | undefined
  /** Throws, so the transaction rolls back, if `record` doesn't match the schema: storage never holds one that won't read. */
  put(record: ShopRecord): void
  readErrors(): AlarmErrors | undefined
  /** `undefined` clears it. */
  writeErrors(errors: AlarmErrors | undefined): void
  /** `optional`: a failure is ignored rather than failing the section's caller. */
  setAlarm(at: number, options?: { readonly optional?: boolean }): void
  deleteAlarm(options?: { readonly optional?: boolean }): void
  /** Deletes all storage. Before compatibility date 2026-02-24 that keeps the alarm: delete it too. */
  deleteAll(): void
}

type AlarmOp =
  | { readonly kind: 'set'; readonly at: number; readonly optional: boolean }
  | { readonly kind: 'delete'; readonly optional: boolean }
  | { readonly kind: 'deleteAll' }

export class RecordStore extends Context.Service<
  RecordStore,
  {
    /** Runs `section` under the instance's lock (see the header). */
    critical<T>(section: (tx: CriticalTx) => T, options?: { readonly alarm?: boolean }): Effect.Effect<T, StorageError>
    /** The record, outside any critical section. */
    readonly read: Effect.Effect<ShopRecord | undefined, StorageError>
    /** As `read`, but a value that doesn't match the schema reads as no record (see CriticalTx.peek). */
    readonly peek: Effect.Effect<ShopRecord | undefined, StorageError>
    readonly readErrors: Effect.Effect<AlarmErrors | undefined, StorageError>
    readonly writeErrors: (errors: AlarmErrors | undefined) => Effect.Effect<void, StorageError>
    readonly alarm: Effect.Effect<number | null, StorageError>
  }
>()('@chr33s/shopify-session-storage-do/RecordStore') {
  static layer(storage: StoragePort): Layer.Layer<RecordStore> {
    return Layer.sync(RecordStore, () => RecordStore.of(makeRecordStore(storage)))
  }
}

const isShopRecord = Schema.is(ShopRecordSchema)
const isAlarmErrors = Schema.is(AlarmErrorsSchema)

const attempt = <T>(run: () => T | Promise<T>): Effect.Effect<T, StorageError> =>
  Effect.tryPromise({ try: async () => run(), catch: (cause) => new StorageError({ cause }) })

export function makeRecordStore(storage: StoragePort): RecordStore['Service'] {
  // Serialises sections across the fibers of one event (input gates only hold back new events).
  const lock = Semaphore.makeUnsafe(1)
  // What storage holds is checked, not trusted: a value that isn't a record fails the call instead of being misread.
  const getRecord = (): ShopRecord | undefined => stored(RECORD_KEY, isShopRecord)
  const peekRecord = (): ShopRecord | undefined => {
    const value = storage.kv.get(RECORD_KEY)
    return isShopRecord(value) ? value : undefined
  }
  const getErrors = (): AlarmErrors | undefined => stored(ALARM_ERROR_KEY, isAlarmErrors)
  const stored = <A>(key: string, is: (value: unknown) => value is A): A | undefined => {
    const value = storage.kv.get(key)
    if (value === undefined || is(value)) {
      return value
    }
    throw new TypeError(`Stored ${key} does not match its schema`)
  }
  // Checked on the way in as well, so a bad value fails the write that made it rather than every later read.
  const putChecked = <A>(key: string, value: A, is: (value: unknown) => value is A): void => {
    if (!is(value)) {
      throw new TypeError(`Refusing to store a ${key} that does not match its schema`)
    }
    storage.kv.put(key, value)
  }
  const putRecord = (record: ShopRecord): void => putChecked(RECORD_KEY, record, isShopRecord)
  const setErrors = (errors: AlarmErrors | undefined): void => {
    if (errors) {
      putChecked(ALARM_ERROR_KEY, errors, isAlarmErrors)
    } else {
      storage.kv.delete(ALARM_ERROR_KEY)
    }
  }
  const runOp = async (op: AlarmOp): Promise<void> => {
    if (op.kind === 'deleteAll') {
      await storage.deleteAll()
      return
    }
    try {
      await (op.kind === 'set' ? storage.setAlarm(op.at) : storage.deleteAlarm())
    } catch (error) {
      if (!op.optional) {
        throw error
      }
    }
  }

  return {
    critical: (section, options) =>
      lock.withPermit(
        Effect.uninterruptible(
          // One native async function: the only awaits are storage ones (see the header).
          attempt(async () => {
            const alarmAt = options?.alarm ? await storage.getAlarm() : null
            const ops: Array<AlarmOp> = []
            const tx: CriticalTx = {
              alarmAt,
              get: getRecord,
              peek: peekRecord,
              put: putRecord,
              readErrors: getErrors,
              writeErrors: setErrors,
              setAlarm: (at, opts) => ops.push({ kind: 'set', at, optional: opts?.optional === true }),
              deleteAlarm: (opts) => ops.push({ kind: 'delete', optional: opts?.optional === true }),
              deleteAll: () => {
                storage.kv.delete(RECORD_KEY)
                storage.kv.delete(ALARM_ERROR_KEY)
                ops.push({ kind: 'deleteAll' })
              },
            }
            const result = storage.transactionSync(() => section(tx))
            for (const op of ops) {
              await runOp(op)
            }
            return result
          }),
        ),
      ),
    read: attempt(getRecord),
    peek: attempt(peekRecord),
    readErrors: attempt(getErrors),
    writeErrors: (errors) => lock.withPermit(Effect.uninterruptible(attempt(() => setErrors(errors)))),
    alarm: attempt(() => storage.getAlarm()),
  }
}
