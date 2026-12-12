// Critical sections (src/services/record-store.ts): synchronous, transactional, serialised, alarm changes after.

import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'

import { StorageError } from '../../../src/errors.js'
import { RecordStore, makeRecordStore } from '../../../src/services/record-store.js'
import type { ShopRecord } from '../../../src/types.js'
import { FakeAlarm, FakeStore, fakeStorage } from '../core/fakes.js'

// What another realm's Uint8Array looks like here: a real typed array whose prototype isn't this Uint8Array's.
const foreign = (length: number): Uint8Array => {
  const bytes = new Uint8Array(length)
  const typedArrayPrototype: object | null = Reflect.getPrototypeOf(Uint8Array.prototype)
  Reflect.setPrototypeOf(bytes, Object.create(typedArrayPrototype))
  return bytes
}

const record = (pairObtainedAt: number): ShopRecord => ({ v: 1, shop: 'a.myshopify.com', pairObtainedAt })

function setup() {
  const alarm = new FakeAlarm()
  const store = new FakeStore(alarm)
  const port = fakeStorage(store, alarm)
  return { alarm, store, port, records: makeRecordStore(port) }
}

describe('RecordStore.critical', () => {
  it.effect('reads and writes synchronously, then applies the alarm changes in order', () =>
    Effect.gen(function* () {
      const { alarm, store, records } = setup()
      const result = yield* records.critical((tx) => {
        assert.isUndefined(tx.get())
        tx.put(record(1))
        tx.setAlarm(10)
        tx.deleteAlarm()
        tx.setAlarm(20)
        // Queued, not applied yet: the section can't await them.
        assert.isNull(alarm.at)
        return tx.get()?.pairObtainedAt
      })
      assert.strictEqual(result, 1)
      assert.deepStrictEqual(store.record, record(1))
      // Applied in order: the last change wins.
      assert.strictEqual(alarm.at, 20)
    }),
  )

  it.effect('reads the alarm inside the lock when asked to', () =>
    Effect.gen(function* () {
      const { alarm, records } = setup()
      alarm.at = 42
      assert.strictEqual(yield* records.critical((tx) => tx.alarmAt, { alarm: true }), 42)
      assert.isNull(yield* records.critical((tx) => tx.alarmAt))
    }),
  )

  it.effect('rolls the section back and runs no alarm change when it throws', () =>
    Effect.gen(function* () {
      const { alarm, store, records } = setup()
      store.record = record(1)
      const failure = new Error('boom')
      const error = yield* records
        .critical((tx) => {
          tx.put(record(2))
          tx.setAlarm(5)
          throw failure
        })
        .pipe(Effect.flip)
      assert.instanceOf(error, StorageError)
      assert.strictEqual(error.cause, failure)
      assert.deepStrictEqual(store.record, record(1))
      assert.isNull(alarm.at)
    }),
  )

  it.effect('ignores a failed optional alarm change and fails on a required one, after committing', () =>
    Effect.gen(function* () {
      const { alarm, store, records } = setup()
      alarm.set = () => Promise.reject(new Error('cannot set'))
      yield* records.critical((tx) => {
        tx.put(record(1))
        tx.setAlarm(1, { optional: true })
      })
      const error = yield* records
        .critical((tx) => {
          tx.put(record(2))
          tx.setAlarm(1)
        })
        .pipe(Effect.flip)
      assert.instanceOf(error, StorageError)
      // The record is committed before the alarm is touched, as a put followed by setAlarm was before.
      assert.deepStrictEqual(store.record, record(2))
    }),
  )

  it.effect('deletes everything, then clears the alarm only if asked', () =>
    Effect.gen(function* () {
      for (const asked of [true, false]) {
        const { alarm, store, records } = setup()
        // Old compat dates: deleteAll() leaves the alarm, so only an explicit delete clears it.
        store.deleteAllKeepsAlarm = true
        store.record = record(1)
        alarm.errors = { count: 2 }
        alarm.at = 9
        yield* records.critical((tx) => {
          tx.deleteAll()
          if (asked) {
            tx.deleteAlarm()
          }
        })
        assert.isUndefined(store.record)
        assert.isUndefined(alarm.errors)
        assert.strictEqual(alarm.at, asked ? null : 9)
      }
    }),
  )

  it.effect('serialises sections across fibers, including their alarm changes', () =>
    Effect.gen(function* () {
      const { alarm, port } = setup()
      let open: (() => void) | undefined
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      const order: Array<string> = []
      // The first section's alarm change blocks; the second section must not start until it is done.
      alarm.set = async (at) => {
        order.push(`set ${at}`)
        await gate
      }
      const records = makeRecordStore(port)
      const first = yield* Effect.forkChild(
        records.critical((tx) => {
          order.push('first')
          tx.setAlarm(1)
        }),
      )
      yield* Effect.yieldNow
      const second = yield* Effect.forkChild(records.critical(() => order.push('second')))
      yield* Effect.yieldNow
      assert.deepStrictEqual(order, ['first', 'set 1'])
      yield* Effect.sync(() => open?.())
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      assert.deepStrictEqual(order, ['first', 'set 1', 'second'])
    }),
  )

  it.effect('does not release the lock while an interrupted critical section is still running', () =>
    Effect.gen(function* () {
      const { port } = setup()
      const order: Array<string> = []
      let releaseAlarm: (() => void) | undefined
      const records = makeRecordStore({
        ...port,
        setAlarm: (at) => {
          order.push(`set ${at}`)
          return new Promise<void>((resolve) => {
            releaseAlarm = () => {
              order.push(`done ${at}`)
              resolve()
            }
          })
        },
      })
      const first = yield* Effect.forkChild(
        records.critical((tx) => {
          order.push('first')
          tx.setAlarm(1)
        }),
      )
      yield* Effect.yieldNow
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(first))
      const second = yield* Effect.forkChild(records.critical(() => order.push('second')))
      yield* Effect.yieldNow
      assert.deepStrictEqual(order, ['first', 'set 1'])
      yield* Effect.sync(() => releaseAlarm?.())
      yield* Fiber.join(interrupting)
      yield* Fiber.join(second)
      assert.deepStrictEqual(order, ['first', 'set 1', 'done 1', 'second'])
    }),
  )
})

describe('RecordStore schema checks', () => {
  it.effect('reads a record whose sealed bytes come from another realm', () =>
    Effect.gen(function* () {
      const { port } = setup()
      const token = { kid: 'k', iv: foreign(12), ct: foreign(32) }
      assert.notInstanceOf(token.iv, Uint8Array)
      const stored = { ...record(1), token }
      const records = makeRecordStore({ ...port, kv: { ...port.kv, get: () => stored } })
      assert.strictEqual(yield* records.read, stored)
    }),
  )

  it.effect('refuses to write a record that would not read back, leaving storage as it was', () =>
    Effect.gen(function* () {
      const { port } = setup()
      const written: Array<unknown> = []
      const records = makeRecordStore({ ...port, kv: { ...port.kv, put: (_key, value) => written.push(value) } })
      const bad = { ...record(1), expires: Number.POSITIVE_INFINITY }
      const error = yield* Effect.flip(records.critical((tx) => tx.put(bad)))
      assert.instanceOf(error, StorageError)
      assert.deepStrictEqual(written, [])
    }),
  )

  it.effect('accepts optional fields that are present but undefined', () =>
    Effect.gen(function* () {
      const { records } = setup()
      yield* records.critical((tx) => tx.put({ ...record(1), scope: undefined }))
      assert.strictEqual((yield* records.read)?.pairObtainedAt, 1)
    }),
  )

  it.effect('fails a read of a malformed record, which peek reads as none', () =>
    Effect.gen(function* () {
      const { port } = setup()
      const records = makeRecordStore({ ...port, kv: { ...port.kv, get: () => ({ ...record(1), scope: null }) } })
      assert.instanceOf(yield* Effect.flip(records.read), StorageError)
      assert.isUndefined(yield* records.peek)
    }),
  )
})

describe('RecordStore.layer', () => {
  it.effect('provides the store over a storage port', () =>
    Effect.gen(function* () {
      const records = yield* RecordStore
      assert.isUndefined(yield* records.read)
      yield* records.writeErrors({ count: 1 })
      assert.deepStrictEqual(yield* records.readErrors, { count: 1 })
    }).pipe(Effect.provide(RecordStore.layer(setup().port))),
  )
})
