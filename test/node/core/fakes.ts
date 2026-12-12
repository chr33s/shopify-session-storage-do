// Effect-native test doubles for the core's services, and the harness that builds a ShopSessions instance on them.
// Every fake implements its service directly; the harness wires them with the production layers (RecordStore over
// a fake storage port, Registry and LegacyStore over fake KV, the real Reporter, Background and Instance).

import { expect, onTestFinished, vi } from '@effect/vitest'
import { Cause, Context, Deferred, Effect, Exit, Layer, Option, Predicate, Schema } from 'effect'
import type { Scope } from 'effect'
import { Digest } from 'effect/crypto'

import { Instance } from '../../../src/core/instance.js'
import { strip } from '../../../src/core/record.js'
import { AlarmErrors as AlarmErrorsSchema, ShopRecord as ShopRecordSchema } from '../../../src/schema.js'
import { ShopSessions } from '../../../src/core/shop-sessions.js'
import { hostRuntime } from '../../../src/services/clock.js'
import { causeOf } from '../../../src/errors.js'
import { fingerprint } from '../../../src/fingerprint.js'
import { Background } from '../../../src/services/background.js'
import { Keyring } from '../../../src/services/keyring.js'
import { LegacyStore, Registry } from '../../../src/services/kv.js'
import { ALARM_ERROR_KEY, RECORD_KEY, RecordStore } from '../../../src/services/record-store.js'
import type { StoragePort } from '../../../src/services/record-store.js'
import { Reporter } from '../../../src/services/reporter.js'
import { ShopConfig } from '../../../src/services/shop-config.js'
import { AppTokens, Tokens } from '../../../src/services/tokens.js'
import type {
  AlarmErrors,
  GetSessionInput,
  KVNamespaceLike,
  Sealed,
  ShopRecord,
  ShopSessionError,
  TokenCallResult,
} from '../../../src/types.js'

export const SHOP = 'example.myshopify.com'
export const CRED_FP = 'cred-fp-1'
export const T0 = Date.UTC(2026, 9, 1, 12)
export const CUTOFF = Date.UTC(2027, 0, 1)
export const MIN = 60_000
export const HOUR = 60 * MIN
export const DAY = 24 * HOUR

/** Lets pending microtasks and zero-delay timers run (the core's fibers, background work). */
export const settle = (rounds = 5): Effect.Effect<void> =>
  Effect.promise(async () => {
    for (let i = 0; i < rounds; i++) {
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
    }
  })

/** Token fingerprint, as the core computes it. */
export const fp = (token: string): Effect.Effect<string> =>
  fingerprint(token).pipe(Effect.provide(Digest.layerWebCrypto))

/** The logical clock the core reads (`Clock.currentTimeMillis`); timers stay real. */
export class Clock {
  t: number
  constructor(t = T0) {
    this.t = t
  }
  now = (): number => this.t
  advance(ms: number): void {
    this.t += ms
  }
}

/** The alarm and its stored error state. Like storage, it outlives a core: build another on the same fakes. */
export class FakeAlarm {
  at: number | null = null
  sets: Array<number> = []
  deletes = 0
  errors: AlarmErrors | undefined
  async get(): Promise<number | null> {
    return this.at
  }
  async set(at: number): Promise<void> {
    this.at = at
    this.sets.push(at)
  }
  async delete(): Promise<void> {
    this.at = null
    this.deletes++
  }
}

/** Structured clones on the way in and out, like real storage, so callers can't share objects with it. */
export class FakeStore {
  record: ShopRecord | undefined
  puts: Array<ShopRecord> = []
  gets = 0
  deleteAlls = 0
  /** Old compat dates (before 2026-02-24): `deleteAll()` leaves the alarm set. */
  deleteAllKeepsAlarm = false
  /** Optional hook run at the start of every read (to make storage fail). */
  beforeGet: (() => void) | undefined
  failPut: Error | undefined
  constructor(private readonly alarm: FakeAlarm) {}
  get(): ShopRecord | undefined {
    this.gets++
    this.beforeGet?.()
    return this.record === undefined ? undefined : structuredClone(this.record)
  }
  put(record: ShopRecord): void {
    if (this.failPut) {
      throw this.failPut
    }
    this.record = structuredClone(record)
    this.puts.push(structuredClone(record))
  }
  async deleteAll(): Promise<void> {
    this.deleteAlls++
    this.record = undefined
    this.alarm.errors = undefined
    if (!this.deleteAllKeepsAlarm) {
      this.alarm.at = null
    }
  }
}

/**
 * `ctx.storage` over the fakes: the synchronous KV API on `record` and `alarm-error`, `transactionSync` (rolled back
 * on a throw), and the async alarm API (whose methods tests may replace).
 */
export function fakeStorage(store: FakeStore, alarm: FakeAlarm): StoragePort {
  return {
    kv: {
      get(key) {
        if (key === RECORD_KEY) {
          return store.get()
        }
        return key === ALARM_ERROR_KEY && alarm.errors !== undefined ? structuredClone(alarm.errors) : undefined
      },
      put(key, value) {
        if (key === RECORD_KEY && isShopRecord(value)) {
          store.put(value)
        } else if (key === ALARM_ERROR_KEY && isAlarmErrors(value)) {
          alarm.errors = structuredClone(value)
        } else {
          throw new TypeError(`unexpected put of ${key}`)
        }
      },
      delete(key) {
        if (key === RECORD_KEY) {
          const had = store.record !== undefined
          store.record = undefined
          return had
        }
        const had = alarm.errors !== undefined
        if (key === ALARM_ERROR_KEY) {
          alarm.errors = undefined
        }
        return had
      },
    },
    transactionSync(closure) {
      const saved = { record: store.record, errors: alarm.errors, puts: store.puts.length }
      try {
        return closure()
      } catch (error) {
        store.record = saved.record
        alarm.errors = saved.errors
        store.puts.length = saved.puts
        throw error
      }
    },
    deleteAll: () => store.deleteAll(),
    getAlarm: () => alarm.get(),
    setAlarm: (at) => alarm.set(at),
    deleteAlarm: () => alarm.delete(),
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const aad = (field: string): string => `${SHOP}|${field}`

const Peeked = Schema.fromJsonString(Schema.Struct({ aad: Schema.String, plaintext: Schema.String }))
type Peeked = typeof Peeked.Type
const decodePeeked = Schema.decodeUnknownOption(Peeked)
const isShopRecord = Schema.is(ShopRecordSchema)
const isAlarmErrors = Schema.is(AlarmErrorsSchema)

/**
 * Reversible "encryption": the ciphertext is the JSON of { aad, plaintext } with every byte inverted, so it never
 * equals the token text. `open` checks kid and AAD like AES-GCM would.
 */
type KeyringService = Keyring['Service']
type TokensService = Tokens['Service']
type AppTokensService = AppTokens['Service']

export class FakeKeyring implements KeyringService {
  currentKid = 'kid-a'
  get kids(): Array<string> {
    return [this.currentKid]
  }
  unknownKids = new Set<string>()
  seals: Array<{ kid: string; aad: string }> = []
  opens: Array<{ kid: string; aad: string }> = []
  /** Optional step run inside seal/open (crypto may let other events in on the platform). */
  delay: Effect.Effect<void> | undefined
  /**
   * Optional step run inside seal/open, chosen by what is being sealed or opened (its AAD names the field), so a test
   * can interleave at a field without depending on how many crypto calls come before it.
   */
  during: ((op: 'seal' | 'open', aad: string) => Effect.Effect<void> | undefined) | undefined
  private counter = 0

  seal(plaintext: string, aad: string): Effect.Effect<Sealed> {
    return Effect.gen({ self: this }, function* () {
      // As crypto.ts does: sealing anything but a string is a bug, not a value.
      if (typeof plaintext !== 'string' || typeof aad !== 'string') {
        return yield* Effect.die(new TypeError('seal needs string inputs'))
      }
      if (this.delay) {
        yield* this.delay
      }
      const step = this.during?.('seal', aad)
      if (step) {
        yield* step
      }
      this.seals.push({ kid: this.currentKid, aad })
      const iv = new Uint8Array(12)
      iv[0] = ++this.counter
      const bytes = encoder.encode(JSON.stringify({ aad, plaintext }))
      return { kid: this.currentKid, iv, ct: bytes.map((b) => 255 - b) }
    })
  }

  open(sealed: Sealed, aad: string): Effect.Effect<string | undefined> {
    return Effect.gen({ self: this }, function* () {
      if (this.delay) {
        yield* this.delay
      }
      const step = this.during?.('open', aad)
      if (step) {
        yield* step
      }
      this.opens.push({ kid: sealed.kid, aad })
      if (this.unknownKids.has(sealed.kid)) {
        return undefined
      }
      const parsed = this.peek(sealed)
      return parsed?.aad === aad ? parsed.plaintext : undefined
    })
  }

  /** Test-side helper: what a sealed value holds, regardless of kid. */
  peek(sealed: Sealed | undefined): Peeked | undefined {
    if (!sealed) {
      return undefined
    }
    return Option.getOrUndefined(decodePeeked(decoder.decode(sealed.ct.map((b) => 255 - b))))
  }
}

type KvEntry = { value: string; metadata?: unknown }

/** KV with failure injection. Async like the platform's (Registry and LegacyStore wrap it). */
export class FakeKV implements KVNamespaceLike {
  data = new Map<string, KvEntry>()
  ops: Array<{ op: 'get' | 'put' | 'delete' | 'list'; key?: string }> = []
  failNext: { op: 'get' | 'put' | 'delete'; error: Error } | undefined
  /** Optional hook awaited after get has read the value (the response is in flight while other events run). */
  holdGet: (() => Promise<void>) | undefined

  private maybeFail(op: 'get' | 'put' | 'delete'): void {
    if (this.failNext?.op === op) {
      const { error } = this.failNext
      this.failNext = undefined
      throw error
    }
  }

  // oxlint-disable-next-line quality/no-unknown-returns -- KV's json reader returns whatever JSON was stored
  async get(key: string, _type: 'json'): Promise<unknown> {
    this.ops.push({ op: 'get', key })
    this.maybeFail('get')
    const entry = this.data.get(key)
    if (this.holdGet) {
      await this.holdGet()
    }
    // Like KV: the json reader throws SyntaxError on a non-JSON value.
    return entry === undefined ? null : JSON.parse(entry.value)
  }

  async put(key: string, value: string, options?: { metadata?: unknown }): Promise<void> {
    this.ops.push({ op: 'put', key })
    this.maybeFail('put')
    this.data.set(key, { value, metadata: options?.metadata })
  }

  async delete(key: string): Promise<void> {
    this.ops.push({ op: 'delete', key })
    this.maybeFail('delete')
    this.data.delete(key)
  }

  async list(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
    this.ops.push({ op: 'list' })
    const keys = [...this.data.keys()].filter((k) => k.startsWith(options.prefix ?? '')).sort()
    const start = options.cursor ? Number(options.cursor) : 0
    const limit = options.limit ?? 1000
    const page = keys.slice(start, start + limit)
    const end = start + page.length
    const complete = end >= keys.length
    return strip({
      keys: page.map((name) => ({ name })),
      list_complete: complete,
      cursor: complete ? undefined : String(end),
    })
  }

  /** Test-side: put a JSON value directly. */
  setJson(key: string, value: unknown): void {
    this.data.set(key, { value: JSON.stringify(value) })
  }
}

/** Completes deferreds once a call count is reached. */
class CallWaiters {
  private readonly waiters: Array<{ count: number; done: Deferred.Deferred<void> }> = []
  wait(count: number, made: () => number): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (made() >= count) {
        return Effect.void
      }
      const done = Deferred.makeUnsafe<void>()
      this.waiters.push({ count, done })
      return Deferred.await(done)
    })
  }
  notify(made: number): void {
    for (const waiter of Array.from(this.waiters)) {
      if (made >= waiter.count) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1)
        Deferred.doneUnsafe(waiter.done, Exit.void)
      }
    }
  }
}

/** A token call the test answers later: succeed with a result, or fail with an error (an ambiguous exception). */
export type PendingCall = Deferred.Deferred<TokenCallResult, Error>

type Scripted = TokenCallResult | PendingCall | Error

const exception = (sentAt: number): TokenCallResult => ({
  outcome: 'transient',
  sentAt,
  ambiguous: true,
  code: 'exception',
})

/** Plays one scripted answer; an error (scripted, or a pending call failed) is a possibly-processed exception. */
function answer(next: Scripted, sentAt: number): Effect.Effect<TokenCallResult> {
  if (next instanceof Error) {
    return Effect.succeed(exception(sentAt))
  }
  if (Predicate.hasProperty(next, 'outcome')) {
    return Effect.succeed(next)
  }
  return Deferred.await(next).pipe(Effect.orElseSucceed(() => exception(sentAt)))
}

/**
 * Scripted Shopify token endpoint. An unscripted call is recorded in `unexpected` and answered as an exception (which
 * the core treats as ambiguous); the harness fails the test if any happened or if scripted results were left over.
 */
export class FakeTokens implements TokensService {
  calls: Array<{ kind: 'refresh' | 'migrate'; shop: string; token: string }> = []
  unexpected: Array<{ kind: 'refresh' | 'migrate'; token: string }> = []
  private readonly queues = { refresh: [] as Array<Scripted>, migrate: [] as Array<Scripted> }
  private readonly waiters = new CallWaiters()

  constructor(private readonly clock: Clock) {}

  /** Queue results for refresh calls, consumed in order. */
  onRefresh(...results: Array<Scripted>): this {
    this.queues.refresh.push(...results)
    return this
  }

  onMigrate(...results: Array<Scripted>): this {
    this.queues.migrate.push(...results)
    return this
  }

  /** Queue a refresh whose answer the test gives later (`Deferred.succeed` / `Deferred.fail`). */
  deferRefresh(): PendingCall {
    const call = Deferred.makeUnsafe<TokenCallResult, Error>()
    this.queues.refresh.push(call)
    return call
  }

  deferMigrate(): PendingCall {
    const call = Deferred.makeUnsafe<TokenCallResult, Error>()
    this.queues.migrate.push(call)
    return call
  }

  /** Completes once `count` calls have been made in total. */
  waitForCalls(count: number): Effect.Effect<void> {
    return this.waiters.wait(count, () => this.calls.length)
  }

  refresh(shop: string, refreshToken: string): Effect.Effect<TokenCallResult> {
    return this.take('refresh', shop, refreshToken)
  }

  migrate(shop: string, legacyToken: string): Effect.Effect<TokenCallResult> {
    return this.take('migrate', shop, legacyToken)
  }

  pending(kind: 'refresh' | 'migrate'): number {
    return this.queues[kind].length
  }

  private take(kind: 'refresh' | 'migrate', shop: string, token: string): Effect.Effect<TokenCallResult> {
    return Effect.suspend(() => {
      const sentAt = this.clock.now()
      this.calls.push({ kind, shop, token })
      this.waiters.notify(this.calls.length)
      const next = this.queues[kind].shift()
      if (next === undefined) {
        this.unexpected.push({ kind, token })
        return Effect.succeed(exception(sentAt))
      }
      return answer(next, sentAt)
    })
  }
}

/** Scripted application-only token grant. Unscripted mints are recorded and answered as exceptions, like FakeTokens. */
export class FakeAppTokens implements AppTokensService {
  kid = 'sig-kid-1'
  calls: Array<string> = []
  unexpected = 0
  private readonly queue: Array<Scripted> = []
  private readonly waiters = new CallWaiters()

  constructor(private readonly clock: Clock) {}

  /** Completes once `count` mints have been made in total. */
  waitForCalls(count: number): Effect.Effect<void> {
    return this.waiters.wait(count, () => this.calls.length)
  }

  onMint(...results: Array<Scripted>): this {
    this.queue.push(...results)
    return this
  }

  deferMint(): PendingCall {
    const call = Deferred.makeUnsafe<TokenCallResult, Error>()
    this.queue.push(call)
    return call
  }

  pending(): number {
    return this.queue.length
  }

  mint(shop: string): Effect.Effect<TokenCallResult> {
    return Effect.suspend(() => {
      const sentAt = this.clock.now()
      this.calls.push(shop)
      this.waiters.notify(this.calls.length)
      const next = this.queue.shift()
      if (next === undefined) {
        this.unexpected++
        return Effect.succeed(exception(sentAt))
      }
      return answer(next, sentAt)
    })
  }
}

// ---------------------------------------------------------------------------
// Result builders

/** A successful application-only token grant (no refresh token). */
export function minted(
  clock: Clock,
  access: string,
  fields: { expiresIn?: number | null; scope?: string } = {},
): TokenCallResult {
  return strip({
    outcome: 'success' as const,
    sentAt: clock.now(),
    accessToken: access,
    missing: [],
    requestId: 'req-mint',
    expiresIn: fields.expiresIn === null ? undefined : (fields.expiresIn ?? 3599),
    scope: fields.scope,
  })
}

export function success(
  clock: Clock,
  fields: {
    access: string
    refresh?: string | null
    expiresIn?: number | null
    refreshExpiresIn?: number | null
    scope?: string | null
    sentAt?: number
  },
): TokenCallResult {
  return strip({
    outcome: 'success' as const,
    sentAt: fields.sentAt ?? clock.now(),
    accessToken: fields.access,
    missing: [],
    requestId: 'req-ok',
    refreshToken: fields.refresh === null ? undefined : (fields.refresh ?? `${fields.access}-refresh`),
    expiresIn: fields.expiresIn === null ? undefined : (fields.expiresIn ?? 3600),
    refreshTokenExpiresIn: fields.refreshExpiresIn === null ? undefined : (fields.refreshExpiresIn ?? 90 * 86_400),
    scope: fields.scope === null ? undefined : (fields.scope ?? 'read_products'),
  })
}

export function failure(
  clock: Clock,
  outcome: 'terminal' | 'transient' | 'shop_unavailable' | 'configuration',
  fields: { code?: string; status?: number; ambiguous?: boolean; retryAfterMs?: number; sentAt?: number } = {},
): TokenCallResult {
  const defaults = {
    terminal: { code: 'invalid_request', status: 401 },
    transient: { code: 'http_503', status: 503 },
    shop_unavailable: { code: 'http_402', status: 402 },
    // Shopify answers a wrong client secret with 400 invalid_request (DESIGN §2).
    configuration: { code: 'invalid_request', status: 400 },
  }[outcome]
  return strip({
    outcome,
    sentAt: fields.sentAt ?? clock.now(),
    ambiguous: fields.ambiguous ?? false,
    code: fields.code ?? defaults.code,
    status: fields.status ?? defaults.status,
    requestId: 'req-fail',
    retryAfterMs: fields.retryAfterMs,
  })
}

// ---------------------------------------------------------------------------
// Harness

export type HarnessOptions = {
  /** Enables FakeAppTokens; see `appTokenMode`. */
  appTokens?: boolean
  /** Defaults to `fallback`. Requires `appTokens: true`. */
  appTokenMode?: 'fallback' | 'primary'
  /** Primary mode: treat a mismatched signing kid as a cache miss. */
  strictSigningKid?: boolean
  legacy?: boolean
  migrateLegacy?: boolean
  callerWaitMs?: number
  credFp?: string
  /** Shopify's token endpoint in place of the scripted FakeTokens (model-based tests). */
  endpoint?: TokensService
}

export type Seed = {
  token?: string | null
  refresh?: string | null
  expires?: number | null
  renewAfter?: number | null
  signingKid?: string
  refreshExpires?: number | null
  alternates?: Array<string>
  scope?: string
  source?: ShopRecord['source']
  pairObtainedAt?: number
  chainOriginExpires?: number
  tokenInvalid?: boolean
  needsReauth?: ShopRecord['needsReauth']
  attemptSince?: number
  failures?: ShopRecord['failures']
  mintRejected?: ShopRecord['mintRejected']
  appTokenFps?: Array<string>
}

/** What a new instance may differ in from the harness's first one. */
export type CoreOptions = { credFp?: string; callerWaitMs?: number }

/**
 * Fakes for one shop's object, and a ShopSessions instance (`core`) built on them in the test's scope. `newCore`
 * builds another instance on the same storage, KV and endpoints, as after an eviction.
 */
export const makeHarness = Effect.fnUntraced(function* (options: HarnessOptions = {}) {
  const clock = new Clock()
  const alarm = new FakeAlarm()
  const store = new FakeStore(alarm)
  const keyring = new FakeKeyring()
  const tokens = new FakeTokens(clock)
  const appTokens = options.appTokens ? new FakeAppTokens(clock) : undefined
  const registry = new FakeKV()
  const legacyKv = options.legacy ? new FakeKV() : undefined
  const reports: Array<ShopSessionError> = []
  const waits: Array<Promise<unknown>> = []
  const flags = { migrateLegacy: options.migrateLegacy ?? false }
  const logs: Array<string> = []
  /** The app's `report` hook; tests may replace it. */
  const hooks = {
    report: (error: ShopSessionError): void => {
      reports.push(error)
    },
  }
  vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
    logs.push(args.map(String).join(' '))
  })

  const layerFor = (core: CoreOptions): Layer.Layer<ShopSessions> => {
    const platform = Layer.mergeAll(
      Layer.succeed(
        ShopConfig,
        ShopConfig.of({
          shop: SHOP,
          credFp: core.credFp ?? options.credFp ?? CRED_FP,
          appTokenMode: options.appTokenMode ?? 'fallback',
          strictSigningKid: options.strictSigningKid === true,
          legacyCutoff: CUTOFF,
          migrateLegacy: () => flags.migrateLegacy,
          callerWaitMs: core.callerWaitMs ?? options.callerWaitMs ?? 200,
          // Mint retries don't wait, so tests stay fast.
          mintRetryDelaysMs: [0, 0, 0],
        }),
      ),
      RecordStore.layer(fakeStorage(store, alarm)),
      Layer.succeed(Keyring, keyring),
      Layer.succeed(Tokens, options.endpoint ?? tokens),
      appTokens ? Layer.succeed(AppTokens, appTokens) : Layer.empty,
      Registry.layer(SHOP, { kv: registry, prefix: 'shop-session:' }),
      LegacyStore.layer(SHOP, () => legacyKv),
      Reporter.layer(SHOP, (error) => hooks.report(error)),
      Background.layer((promise) => {
        waits.push(promise)
      }),
      Digest.layerWebCrypto,
    )
    return ShopSessions.layer.pipe(
      Layer.provide(Instance.layer),
      Layer.provide(platform),
      Layer.provide(hostRuntime(clock.now)),
    )
  }

  /** Another instance on the same fakes (storage, KV, endpoints), with fresh in-memory state. */
  const newCore = (core: CoreOptions = {}): Effect.Effect<ShopSessions['Service'], never, Scope.Scope> =>
    Layer.build(layerFor(core)).pipe(Effect.map((context) => Context.get(context, ShopSessions)))

  const core = yield* newCore()

  // Every token call a test causes must be scripted, and every scripted one made.
  onTestFinished(() => {
    expect(tokens.unexpected, 'unscripted token calls').toEqual([])
    expect(
      { refresh: tokens.pending('refresh'), migrate: tokens.pending('migrate') },
      'unused scripted results',
    ).toEqual({ refresh: 0, migrate: 0 })
    expect({ unexpected: appTokens?.unexpected ?? 0, unused: appTokens?.pending() ?? 0 }, 'app token mints').toEqual({
      unexpected: 0,
      unused: 0,
    })
  })

  /** Sealed the way the core would, without counting as one of its seals. */
  const sealed = (plaintext: string, field: 'token' | 'refresh' | 'alternate') =>
    keyring.seal(plaintext, aad(field)).pipe(Effect.tap(() => Effect.sync(() => keyring.seals.pop())))

  /** Writes a record directly, sealing the given plaintexts the way the core would. */
  const seed = Effect.fnUntraced(function* (s: Seed = {}) {
    const token = s.token === undefined ? 'access-1' : s.token
    const refresh = s.refresh === undefined ? (s.source === 'app_token' ? null : 'refresh-1') : s.refresh
    const expires =
      s.expires !== null && (s.expires !== undefined || refresh !== null || s.source === 'app_token')
        ? (s.expires ?? clock.now() + HOUR)
        : undefined
    const source = s.source ?? (refresh === null && expires === undefined ? 'import' : 'exchange')
    const alternates =
      s.alternates && s.alternates.length > 0
        ? yield* Effect.forEach(s.alternates, (alt) => Effect.all({ refresh: sealed(alt, 'alternate'), fp: fp(alt) }))
        : undefined
    const record: ShopRecord = strip({
      v: 1 as const,
      shop: SHOP,
      pairObtainedAt: s.pairObtainedAt ?? clock.now(),
      token: token === null ? undefined : yield* sealed(token, 'token'),
      tokenFp: token === null ? undefined : yield* fp(token),
      expires,
      renewAfter:
        s.renewAfter !== null && (s.renewAfter !== undefined || s.source === 'app_token')
          ? (s.renewAfter ?? (expires ?? clock.now() + HOUR) - 5 * MIN)
          : undefined,
      signingKid: s.signingKid !== undefined || s.source === 'app_token' ? (s.signingKid ?? 'sig-kid-1') : undefined,
      refresh: refresh === null ? undefined : yield* sealed(refresh, 'refresh'),
      refreshFp: refresh === null ? undefined : yield* fp(refresh),
      refreshExpires:
        refresh !== null && s.refreshExpires !== null ? (s.refreshExpires ?? clock.now() + 90 * DAY) : undefined,
      alternates,
      scope: s.scope,
      source,
      chainOriginExpires: s.chainOriginExpires ?? (source === 'exchange' || source === 'import' ? expires : undefined),
      tokenInvalid: s.tokenInvalid ? true : undefined,
      needsReauth: s.needsReauth,
      attemptSince: s.attemptSince,
      failures: s.failures,
      mintRejected: s.mintRejected,
      appTokenFps: s.appTokenFps,
    })
    store.record = structuredClone(record)
    return record
  })

  /** A legacy record (non-expiring token). */
  const seedLegacy = (s: Omit<Seed, 'refresh' | 'expires'> = {}) =>
    seed({ token: 'legacy-1', ...s, refresh: null, expires: null, source: s.source ?? 'import' })

  /** Waits for every waitUntil promise registered so far (and any registered while waiting). */
  const drain = Effect.gen(function* () {
    for (let i = 0; i < 10; i++) {
      const pending = waits.splice(0)
      if (pending.length === 0) {
        yield* settle(2)
        if (waits.length === 0) {
          return
        }
        continue
      }
      yield* Effect.promise(() => Promise.allSettled(pending))
    }
  })

  /** Plaintext of the current stored token / refresh token / alternates / fallback token. */
  const stored = () => {
    const r = store.record
    return {
      token: keyring.peek(r?.token)?.plaintext,
      fallback: keyring.peek(r?.fallback?.token)?.plaintext,
      refresh: keyring.peek(r?.refresh)?.plaintext,
      alternates: (r?.alternates ?? []).map((a) => keyring.peek(a.refresh)?.plaintext),
      record: r,
    }
  }

  return {
    clock,
    alarm,
    store,
    keyring,
    tokens,
    appTokens,
    registry,
    legacyKv,
    reports,
    logs,
    waits,
    flags,
    hooks,
    core,
    newCore,
    seed,
    seedLegacy,
    sealed,
    drain,
    stored,
    get: (minValidityMs?: number, caller: GetSessionInput['caller'] = 'library') =>
      core.getSession(strip({ shop: SHOP, caller, minValidityMs })),
    marker: () => registry.data.get(`shop-session:${SHOP}`),
  }
})

export type Harness = Effect.Success<ReturnType<typeof makeHarness>>

/** What an effect failed or died with, as a caller outside Effect would see it thrown; `undefined` if it succeeded. */
export const thrown = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<unknown, never, R> =>
  effect.pipe(
    Effect.exit,
    Effect.map((exit) => (Exit.isFailure(exit) ? causeOf(Cause.squash(exit.cause)) : undefined)),
  )
