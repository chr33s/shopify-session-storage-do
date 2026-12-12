// The Durable Object shell (DESIGN.md §4.2). It binds the core to ctx.storage and the Worker's env, and only
// ever serves the shop it is named after. This is the one module that imports `cloudflare:workers`.

import { DurableObject } from 'cloudflare:workers'
import { Clock, Effect, Layer, ManagedRuntime, Predicate } from 'effect'
import { Digest } from 'effect/crypto'

import { assertionSigner } from './app-token.js'
import { Instance, errorName } from './core/instance.js'
import { CALLER_WAIT, HOUR, MINT_RETRY_BACKOFF_MS, alarmErrorDelay } from './core/record.js'
import { ShopSessions, handleFor } from './core/shop-sessions.js'
import type { ShopSessionsHandle } from './core/shop-sessions.js'
import { keyringFor } from './crypto.js'
import { ConfigurationError, causeOf } from './errors.js'
import { credentialFingerprint } from './fingerprint.js'
import { Background } from './services/background.js'
import { hostClock, hostRuntime } from './services/clock.js'
import { CryptoLive } from './services/crypto.js'
import { Keyring } from './services/keyring.js'
import { LegacyStore, Registry } from './services/kv.js'
import { ALARM_ERROR_KEY, RECORD_KEY, RecordStore } from './services/record-store.js'
import type { StoragePort } from './services/record-store.js'
import { Reporter, logLine } from './services/reporter.js'
import { ShopConfig } from './services/shop-config.js'
import { AppTokens, Tokens, classified } from './services/tokens.js'
import { canonicalShop } from './shop.js'
import { appTokenEndpoint, tokenEndpoint, tokenTransport } from './token-client.js'
import { DEFAULT_REGISTRY_PREFIX, ShopSessionError } from './types.js'
import type {
  AlarmErrors,
  AppTokenKey,
  AppTokenMode,
  DescribeInput,
  DestroyInput,
  DestroyResult,
  GetSessionInput,
  GetSessionResult,
  ImportLegacyInput,
  ImportLegacyResult,
  InvalidateAndRefreshInput,
  InvalidateAndRefreshResult,
  KVNamespaceLike,
  PutSessionInput,
  PutSessionResult,
  ReportContext,
  ReportUnauthorizedInput,
  ReportUnauthorizedResult,
  RolloverInput,
  RolloverResult,
  ShopRecord,
  ShopSessionStatus,
  ShopSessionsRpc,
  TokenCallResult,
} from './types.js'

export { ShopSessionError } from './types.js'
export type { AppTokenKey, AppTokenMode, ReportContext, ShopSessionsRpc } from './types.js'

export type ShopSessionsDurableObjectOptions<Env> = {
  /** The KV namespace for installed-shop markers. Prefix defaults to `shop-session:`. */
  registry: (env: Env) => { kv: KVNamespaceLike; prefix?: string }
  /** Defaults to `env.SHOPIFY_API_KEY`. */
  apiKey?: (env: Env) => string | undefined
  /** Defaults to `env.SHOPIFY_API_SECRET`. Optional when `appTokenMode` is `primary`. */
  apiSecretKey?: (env: Env) => string | undefined
  /** Comma-separated base64 AES-256 keys, current first. Defaults to `env.SHOPIFY_SESSION_ENCRYPTION_KEYS`. */
  encryptionKeys?: (env: Env) => string | undefined
  /** The legacy KVSessionStorage namespace while importing is on (gate it per environment). Read on every use. */
  legacyKv?: (env: Env) => KVNamespaceLike | undefined
  /** Whether the alarm upgrades legacy tokens to expiring ones. Read every time it is needed; default false. */
  migrateLegacy?: (env: Env) => boolean
  /**
   * Private key for application-only tokens (its public JWK registered on the app). In `fallback` mode,
   * `loadOfflineSession` serves an app token while the refresh-token chain can't produce one; in `primary` mode,
   * every offline load comes from an app-token cache. Read when the instance starts.
   */
  appTokenKey?: (env: Env) => AppTokenKey | undefined
  /** Defaults to `fallback`. `primary` requires `appTokenKey` (DESIGN.md §6.11). */
  appTokenMode?: AppTokenMode | ((env: Env) => AppTokenMode | undefined)
  /** Primary mode: a cached token from another `signingKid` is a miss, so rolling the JWK remints at once. */
  strictSigningKid?: boolean | ((env: Env) => boolean)
  /** When legacy tokens stop being served (ms epoch). Defaults to 2027-01-01T00:00:00Z. */
  legacyCutoff?: number
  /** Accept `*.myshopify.io` shops. Must match the adapter's setting. */
  allowMyshopifyIo?: boolean
  /** Receives every report; none carries a secret. Every report is also logged with `console.error`. */
  report?: (error: ShopSessionError, context: ReportContext) => void
  /** Tests: the fetch token calls go through. */
  fetch?: typeof fetch
  /** Tests: the clock, in ms. */
  now?: () => number
}

/** The RPC surface of a ShopSessions Durable Object. */
export interface ShopSessionsDurableObject<Env = unknown> extends DurableObject<Env>, ShopSessionsRpc {
  alarm(): Promise<void>
}

export type ShopSessionsDurableObjectClass<Env = unknown> = new (
  ctx: DurableObjectState,
  env: Env,
) => ShopSessionsDurableObject<Env>

const DEFAULT_LEGACY_CUTOFF = Date.UTC(2027, 0, 1)
/** When this isolate last reported a broken app token key (see reportAppTokenKey). */
let appTokenKeyReportedAt = -Infinity

/**
 * The Durable Object class to export from the Worker (and bind as the `ShopSessions` namespace). Wrap it with
 * `Sentry.instrumentDurableObjectWithSentry` if you like; it is an ordinary `DurableObject` subclass.
 */
export function createShopSessionsDurableObject<Env>(
  options: ShopSessionsDurableObjectOptions<Env>,
): ShopSessionsDurableObjectClass<Env> {
  if (typeof options?.registry !== 'function') {
    throw new TypeError('createShopSessionsDurableObject: options.registry(env) is required')
  }

  class ShopSessionsObject extends DurableObject<Env> implements ShopSessionsRpc {
    // A plain property rather than private methods: prototype methods are callable over RPC.
    private readonly shell: Shell<Env>

    constructor(ctx: DurableObjectState, env: Env) {
      super(ctx, env)
      this.shell = new Shell(ctx, env, options)
    }

    async getSession(input: GetSessionInput): Promise<GetSessionResult> {
      return (await this.shell.rpcCore(input)).getSession(input)
    }

    async putSession(input: PutSessionInput): Promise<PutSessionResult> {
      return (await this.shell.rpcCore(input)).putSession(input)
    }

    async reportUnauthorized(input: ReportUnauthorizedInput): Promise<ReportUnauthorizedResult> {
      return (await this.shell.rpcCore(input)).reportUnauthorized(input)
    }

    async invalidateAndRefresh(input: InvalidateAndRefreshInput): Promise<InvalidateAndRefreshResult> {
      return (await this.shell.rpcCore(input)).invalidateAndRefresh(input)
    }

    async destroy(input: DestroyInput): Promise<DestroyResult> {
      return (await this.shell.rpcCore(input)).destroy(input)
    }

    async importLegacy(input: ImportLegacyInput): Promise<ImportLegacyResult> {
      return (await this.shell.rpcCore(input)).importLegacy(input)
    }

    async rollover(input: RolloverInput): Promise<RolloverResult> {
      return (await this.shell.rpcCore(input)).rollover(input)
    }

    async describe(input: DescribeInput): Promise<ShopSessionStatus> {
      return (await this.shell.rpcCore(input)).describe(input)
    }

    async alarm(): Promise<void> {
      await this.shell.alarm()
    }
  }

  return ShopSessionsObject
}

/** Per-instance state behind the RPC methods. One core per instance: it holds `version` and the single flights. */
class Shell<Env> {
  private pending: { shop: string; core: Promise<ShopSessionsHandle> } | undefined
  /** When this instance last reported each configuration error code. */
  private readonly reportedAt = new Map<string, number>()

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly options: ShopSessionsDurableObjectOptions<Env>,
  ) {}

  /** The core for an RPC call. A configuration error throws on every call and is reported once per instance. */
  async rpcCore(input: { shop: string }): Promise<ShopSessionsHandle> {
    try {
      return await this.coreFor(input)
    } catch (error) {
      if (isConfigurationError(error) && !this.reportedAt.has(error.context.code)) {
        this.reportedAt.set(error.context.code, this.now())
        this.emit(error)
      }
      throw error
    }
  }

  /** The core, once `input.shop` is known to name this object. Configuration problems throw on every call. */
  coreFor(input: { shop: string }): Promise<ShopSessionsHandle> {
    const shop: unknown = typeof input === 'object' && input !== null ? input.shop : undefined
    if (typeof shop !== 'string' || canonicalShop(shop, this.shopOptions()) !== shop) {
      return Promise.reject(new TypeError('ShopSessions: input.shop must be a canonical shop domain'))
    }
    // `ctx.id.name` is the name the stub was made from, where the runtime exposes it.
    const name = this.ctx.id.name
    if ((name !== undefined && name !== shop) || (this.pending !== undefined && this.pending.shop !== shop)) {
      return Promise.reject(new TypeError('ShopSessions: input.shop does not match this object'))
    }
    if (!this.pending) {
      const pending = { shop, core: this.build(shop) }
      this.pending = pending
      // A failed build isn't kept: the next call retries it, and throws again until the config is fixed.
      pending.core.catch(() => {
        if (this.pending === pending) {
          this.pending = undefined
        }
      })
    }
    return this.pending.core
  }

  /** Never throws because of configuration: it re-arms with the error backoff and reports at most hourly instead. */
  async alarm(): Promise<void> {
    const record = await this.ctx.storage.get<ShopRecord>(RECORD_KEY)
    if (!record) {
      return
    }
    const shop =
      Predicate.hasProperty(record, 'shop') && Predicate.isString(record.shop) ? record.shop : (this.ctx.id.name ?? '')
    let core: ShopSessionsHandle
    try {
      core = await this.coreFor({ shop })
    } catch (error) {
      await this.alarmCouldNotStart(shop, error)
      return
    }
    await core.alarm()
  }

  private async alarmCouldNotStart(shop: string, error: unknown): Promise<void> {
    const storage = this.ctx.storage
    const now = this.now()
    const report =
      error instanceof ShopSessionError
        ? error
        : new ShopSessionError('Alarm could not start', {
            shop,
            op: 'alarm',
            kind: 'configuration',
            code: errorName(error),
          })
    const code = report.context.code
    // In storage, not memory: the object is usually evicted between alarms. An RPC on this instance may have just
    // reported the same error, which counts too.
    const previous = await storage.get<AlarmErrors>(ALARM_ERROR_KEY)
    const lastReport = Math.max(previous?.reportedAt ?? -Infinity, this.reportedAt.get(code) ?? -Infinity)
    const reporting = now - lastReport >= HOUR
    const errors: AlarmErrors = { count: (previous?.count ?? 0) + 1, reportedAt: reporting ? now : lastReport }
    if (reporting) {
      this.reportedAt.set(code, now)
      this.emit(report)
    } else {
      log(report)
    }
    // The build awaited crypto: nothing to re-arm if a destroy got in meanwhile.
    if ((await storage.get(RECORD_KEY)) === undefined) {
      return
    }
    await storage.put(ALARM_ERROR_KEY, errors)
    await storage.setAlarm(now + alarmErrorDelay(errors.count))
  }

  /**
   * The core for `shop`: its layer built once in a runtime of its own. A configuration error disposes the runtime
   * and throws a ShopSessionError, so the next call builds again (and throws again until the config is fixed).
   */
  private async build(shop: string): Promise<ShopSessionsHandle> {
    const runtime = ManagedRuntime.make(this.layer(shop))
    try {
      await runtime.context()
    } catch (error) {
      await runtime.dispose()
      const cause = causeOf(error)
      throw cause instanceof ConfigurationError ? configurationError(cause) : cause
    }
    return handleFor(runtime)
  }

  /** The shop's core over this object's storage and the Worker's env. Fails with ConfigurationError. */
  private layer(shop: string): Layer.Layer<ShopSessions, ConfigurationError> {
    const { ctx, env, options } = this
    const now = () => this.now()
    const fail = (code: string, message: string) => Effect.fail(new ConfigurationError({ shop, code, message }))
    const reportAppTokenKey = (reason: string) => Effect.sync(() => this.reportAppTokenKey(shop, reason))
    const allowMyshopifyIo = options.allowMyshopifyIo === true

    const core = Effect.gen(function* () {
      const apiKey = options.apiKey ? options.apiKey(env) : envString(env, 'SHOPIFY_API_KEY')
      const apiSecretKey = options.apiSecretKey ? options.apiSecretKey(env) : envString(env, 'SHOPIFY_API_SECRET')
      const keys = options.encryptionKeys
        ? options.encryptionKeys(env)
        : envString(env, 'SHOPIFY_SESSION_ENCRYPTION_KEYS')
      const appTokenMode = resolveAppTokenMode(options.appTokenMode, env)
      if (!present(apiKey)) {
        return yield* fail('missing_api_key', 'The app API key (SHOPIFY_API_KEY) is missing or empty')
      }
      if (appTokenMode !== 'primary' && !present(apiSecretKey)) {
        return yield* fail('missing_api_secret', 'The app API secret (SHOPIFY_API_SECRET) is missing or empty')
      }
      const registry = options.registry(env)
      if (!Predicate.hasProperty(registry, 'kv') || !registry.kv) {
        return yield* fail('missing_registry', 'options.registry(env) returned no KV namespace')
      }
      // Keyring messages name the bad entry by position and never contain key material.
      const keyring = yield* keyringFor(keys).pipe(
        Effect.mapError((error) => new ConfigurationError({ shop, code: 'keyring', message: error.message })),
      )
      const tokens = present(apiSecretKey)
        ? yield* tokenEndpoint({ apiKey, apiSecretKey, allowMyshopifyIo })
        : unavailableTokens
      const credFp = yield* credentialFingerprint(
        apiKey,
        present(apiSecretKey) ? apiSecretKey : `app-token:${appTokenMode}`,
      )

      // Fallback mode: a broken key turns the fallback off but must not take the chain down. Primary mode fails hard.
      const appTokens = yield* Effect.try({
        try: () => options.appTokenKey?.(env),
        catch: (error) => `appTokenKey(env) threw ${errorName(error)}`,
      }).pipe(
        Effect.flatMap((key) =>
          key === undefined
            ? Effect.undefined
            : assertionSigner(apiKey, key).pipe(
                Effect.mapError((error) => error.message),
                Effect.flatMap((signer) => appTokenEndpoint({ apiKey, signer, allowMyshopifyIo })),
              ),
        ),
        Effect.catch((error) =>
          appTokenMode === 'primary'
            ? fail('app_token_key', error)
            : reportAppTokenKey(error).pipe(Effect.as(undefined)),
        ),
      )
      if (appTokenMode === 'primary' && !appTokens) {
        return yield* fail(
          'missing_app_token_key',
          'appTokenMode is primary but appTokenKey is missing or could not be loaded',
        )
      }

      // The object is named after its shop; a record for another shop means it was addressed wrongly once already.
      const existing = yield* Effect.promise(() => ctx.storage.get(RECORD_KEY))
      if (Predicate.hasProperty(existing, 'shop') && existing.shop !== shop) {
        return yield* fail('shop_mismatch', 'The stored record belongs to another shop')
      }
      // Critical sections run on the synchronous KV API, which only SQLite-backed objects have.
      const storage: StoragePort = ctx.storage
      if (!isSqliteBacked(storage)) {
        return yield* fail('kv_storage', 'The class must be SQLite-backed (new_sqlite_classes in its migration)')
      }

      const config = ShopConfig.of({
        shop,
        credFp,
        appTokenMode,
        strictSigningKid:
          typeof options.strictSigningKid === 'function'
            ? options.strictSigningKid(env) === true
            : options.strictSigningKid === true,
        legacyCutoff: options.legacyCutoff ?? DEFAULT_LEGACY_CUTOFF,
        migrateLegacy: () => options.migrateLegacy?.(env) === true,
        callerWaitMs: CALLER_WAIT,
        mintRetryDelaysMs: MINT_RETRY_BACKOFF_MS,
      })
      const platform = Layer.mergeAll(
        Layer.succeed(ShopConfig, config),
        RecordStore.layer(storage),
        Layer.succeed(Keyring, keyring),
        Layer.succeed(Tokens, guardTokens(tokens)),
        appTokens ? Layer.succeed(AppTokens, guardAppTokens(appTokens)) : Layer.empty,
        Registry.layer(shop, { kv: registry.kv, prefix: registry.prefix ?? DEFAULT_REGISTRY_PREFIX }),
        // Read on every use, so switching the import off takes effect without a new instance.
        LegacyStore.layer(shop, () => options.legacyKv?.(env) ?? undefined),
        Reporter.layer(shop, (error) => options.report?.(error, error.context)),
        Background.layer((promise) => ctx.waitUntil(promise)),
        Digest.layerWebCrypto,
      )
      return ShopSessions.layer.pipe(
        Layer.provide(Instance.layer),
        Layer.provide(platform),
        Layer.provide(hostRuntime(now)),
      )
    })
    return Layer.unwrap(core).pipe(
      Layer.provide(Layer.mergeAll(CryptoLive, tokenTransport(options.fetch), hostClock(now))),
    )
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now()
  }

  /** Every object in the isolate builds with the same key: report it at most hourly per isolate, log it otherwise. */
  private reportAppTokenKey(shop: string, reason: string): void {
    const error = new ShopSessionError(`ShopSessions: ${reason}; the app-token fallback is off`, {
      shop,
      op: 'config',
      kind: 'configuration',
      code: 'app_token_key',
    })
    const now = this.now()
    if (now - appTokenKeyReportedAt < HOUR) {
      return log(error)
    }
    appTokenKeyReportedAt = now
    this.emit(error)
  }

  private shopOptions() {
    return { allowMyshopifyIo: this.options.allowMyshopifyIo === true }
  }

  private emit(error: ShopSessionError): void {
    log(error)
    try {
      this.options.report?.(error, error.context)
    } catch {
      // A failing reporter must not break session handling.
    }
  }
}

function log(error: ShopSessionError): void {
  logLine(error.message, error.context)
}

/**
 * A key-value-backed object has the types but not the synchronous API at runtime: workerd still hands out
 * `storage.kv`, and its methods throw. So the check makes one harmless synchronous read.
 */
function isSqliteBacked(storage: StoragePort): boolean {
  try {
    if (!Predicate.hasProperty(storage, 'transactionSync')) {
      return false
    }
    storage.kv.get(ALARM_ERROR_KEY)
    return true
  } catch {
    return false
  }
}

function isConfigurationError(error: unknown): error is ShopSessionError {
  return error instanceof ShopSessionError && error.context.op === 'config'
}

function envString(env: unknown, name: string): string | undefined {
  return Predicate.hasProperty(env, name) && Predicate.isString(env[name]) ? env[name] : undefined
}

function present(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function resolveAppTokenMode<Env>(
  value: AppTokenMode | ((env: Env) => AppTokenMode | undefined) | undefined,
  env: Env,
): AppTokenMode {
  const resolved = typeof value === 'function' ? value(env) : value
  return resolved === 'primary' ? 'primary' : 'fallback'
}

/** Primary mode without a client secret: no refresh/migrate. */
const unavailable = Effect.map(Clock.currentTimeMillis, (sentAt): TokenCallResult => ({
  outcome: 'configuration',
  sentAt,
  ambiguous: false,
  code: 'missing_api_secret',
}))
const unavailableTokens = Tokens.of({ refresh: () => unavailable, migrate: () => unavailable })

const guardTokens = (tokens: Tokens['Service']) =>
  Tokens.of({
    refresh: (shop, token) => classified(tokens.refresh(shop, token)),
    migrate: (shop, token) => classified(tokens.migrate(shop, token)),
  })

const guardAppTokens = (appTokens: AppTokens['Service']) =>
  AppTokens.of({ kid: appTokens.kid, mint: (shop) => classified(appTokens.mint(shop)) })

/** A configuration error as the RPC caller and `report` see it. */
function configurationError({ shop, code, message }: ConfigurationError): ShopSessionError {
  return new ShopSessionError(`ShopSessions: ${message}`, { shop, op: 'config', kind: 'configuration', code })
}
