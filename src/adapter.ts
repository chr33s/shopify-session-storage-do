import { Session } from '@shopify/shopify-api'
import { Effect, Predicate } from 'effect'
import type { SessionParams as ShopifySessionParams } from '@shopify/shopify-api'

import { RpcError, runFleet } from './fleet/effect.js'
import { strip } from './core/record.js'
import { canonicalShop, offlineId, shopFromOfflineId } from './shop.js'
import type { ShopOptions } from './shop.js'
import { DEFAULT_LOCATION_HINT, ISSUED } from './types.js'
import type {
  DestroyInput,
  DestroyResult,
  GetSessionInput,
  InvalidateAndRefreshInput,
  InvalidateAndRefreshResult,
  IssuedTag,
  NeedsReauthReason,
  PutSessionInput,
  RolloverResult,
  SessionParams,
  ShopSessionStatus,
  ShopSessionsNamespace,
  ShopSessionsRpc,
  TokenlessReason,
} from './types.js'

export type DurableObjectSessionStorageOptions = {
  /** The `ShopSessions` Durable Object namespace binding. */
  namespace: ShopSessionsNamespace
  /** Placement of every shop's object. The first access fixes it, so use the same value at every call site. */
  locationHint?: string
  /** Accept `*.myshopify.io` shops. Must match the Durable Object's setting. */
  allowMyshopifyIo?: boolean
}

export type LoadOfflineSessionOptions = {
  /** How long the returned access token must stay valid. The Durable Object clamps it to [6 min, 40 min]. */
  minValidityMs?: number
}

export type OfflineSessionResult =
  /** `source: 'app_token'`: an application-only token, served while the shop's own chain can't produce one. */
  | { status: 'ok'; session: Session; source?: 'app_token' }
  | { status: 'none' }
  | { status: 'needs_reauth'; since: Date; reason: NeedsReauthReason }
  | { status: 'unavailable'; reason: TokenlessReason; retryAfterMs?: number }

export type DeleteShopOptions = {
  /** When the uninstall happened. A pair obtained after it (a reinstall) is kept. */
  uninstalledAt?: Date
}

export type DeleteShopResult = DestroyResult

export type RolloverOptions = {
  /** Credentials obtained from Shopify at or after this are current and left alone. */
  obtainedBefore: Date
}

const NAME = 'DurableObjectSessionStorage'

/** A stub for the shop's object. Always fresh: a stub broken by an infrastructure error must not be reused. */
export function shopStub(namespace: ShopSessionsNamespace, shop: string, locationHint: string): ShopSessionsRpc {
  // The namespace type is structural, so this entry needn't depend on the Workers types: the stub is the bound class's.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return namespace.get(namespace.idFromName(shop) as never, { locationHint }) as ShopSessionsRpc
}

/** Cloudflare marks transient infrastructure errors `retryable`; `overloaded` ones must not be retried. */
export function isRetryable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const { retryable, overloaded } = error as { retryable?: unknown; overloaded?: unknown }
  return retryable === true && overloaded !== true
}

/** Calls the shop's object, retrying once with a fresh stub after a retryable infrastructure error. */
export const callShopEffect = <T>(
  namespace: ShopSessionsNamespace,
  shop: string,
  locationHint: string,
  call: (stub: ShopSessionsRpc) => Promise<T>,
): Effect.Effect<T, RpcError> =>
  // `try` runs again on the retry, so the retry gets a fresh stub.
  Effect.tryPromise({
    try: () => call(shopStub(namespace, shop, locationHint)),
    catch: (cause) => new RpcError({ cause }),
  }).pipe(Effect.retry({ times: 1, while: (error) => isRetryable(error.cause) }))

/** As callShopEffect, for Promise callers. */
export function callShop<T>(
  namespace: ShopSessionsNamespace,
  shop: string,
  locationHint: string,
  call: (stub: ShopSessionsRpc) => Promise<T>,
): Promise<T> {
  return runFleet(callShopEffect(namespace, shop, locationHint, call))
}

/** A caller's mistake (an invalid argument): it rejects the call as it always has, before any RPC. */
const invalid = (error: Error): Effect.Effect<never> => Effect.die(error)

type Context = {
  readonly namespace: ShopSessionsNamespace
  readonly locationHint: string
  readonly shopOptions: ShopOptions
}

const callIn = <T>(c: Context, shop: string, call: (stub: ShopSessionsRpc) => Promise<T>) =>
  callShopEffect(c.namespace, shop, c.locationHint, call)

const requireShop = (c: Context, shop: string, method: string): Effect.Effect<string> => {
  const canonical = canonicalShop(shop, c.shopOptions)
  return canonical ? Effect.succeed(canonical) : invalid(new Error(`${NAME}: ${method} needs a valid shop domain`))
}

const destroyShop = (c: Context, shop: string, uninstalledAt?: number) => {
  const input: DestroyInput = strip({ shop, uninstalledAt })
  return callIn(c, shop, (stub) => stub.destroy(input))
}

const storeSession = Effect.fnUntraced(function* (c: Context, session: Session) {
  if (session.isOnline) {
    return yield* invalid(new Error(`${NAME}: online sessions are not supported`))
  }
  const shop = canonicalShop(session.shop, c.shopOptions)
  if (!shop || shopFromOfflineId(session.id, c.shopOptions) !== shop) {
    return yield* invalid(
      new Error(`${NAME}: storeSession needs an offline session with a valid shop and id offline_<shop>`),
    )
  }
  const input: PutSessionInput = strip({ shop, session: toSessionParams(shop, session), issued: readIssued(session) })
  yield* callIn(c, shop, (stub) => stub.putSession(input)).pipe(
    // The Durable Object is the only holder of refresh tokens, even when this write failed.
    Effect.ensuring(
      Effect.sync(() => {
        delete session.refreshToken
        delete session.refreshTokenExpires
      }),
    ),
  )
  return true
})

const loadSession = Effect.fnUntraced(function* (c: Context, id: string) {
  const shop = shopFromOfflineId(id, c.shopOptions)
  if (!shop) {
    return undefined
  }
  const result = yield* callIn(c, shop, (stub) => stub.getSession({ shop, caller: 'library' }))
  switch (result.status) {
    case 'ok':
      return issueSession(shop, result.session, result.tokenFp)
    case 'none':
    case 'needs_reauth':
      return undefined
    case 'tokenless':
      // No access token, so the library exchanges in admin requests; background Admin queries fail and get retried.
      return issueSession(shop, { scope: result.scope, expires: result.expires }, '')
    default:
      return yield* Effect.die(unexpectedStatus(result))
  }
})

const loadOfflineSession = Effect.fnUntraced(function* (c: Context, shop: string, options: LoadOfflineSessionOptions) {
  const canonical = yield* requireShop(c, shop, 'loadOfflineSession')
  if (options.minValidityMs !== undefined && !Number.isFinite(options.minValidityMs)) {
    return yield* invalid(new TypeError(`${NAME}: loadOfflineSession minValidityMs must be a finite number`))
  }
  const input: GetSessionInput = strip({ shop: canonical, caller: 'app', minValidityMs: options.minValidityMs })
  const result = yield* callIn(c, canonical, (stub) => stub.getSession(input))
  switch (result.status) {
    case 'ok': {
      const ok: Extract<OfflineSessionResult, { status: 'ok' }> = {
        status: 'ok',
        session: issueSession(canonical, result.session, result.tokenFp),
      }
      if (result.source === 'app_token') {
        ok.source = 'app_token'
      }
      return ok satisfies OfflineSessionResult
    }
    case 'none':
      return { status: 'none' } satisfies OfflineSessionResult
    case 'needs_reauth':
      return {
        status: 'needs_reauth',
        since: new Date(result.since),
        reason: result.reason,
      } satisfies OfflineSessionResult
    case 'tokenless': {
      const unavailable: Extract<OfflineSessionResult, { status: 'unavailable' }> = {
        status: 'unavailable',
        reason: result.reason,
      }
      if (isFiniteNumber(result.retryAfterMs)) {
        unavailable.retryAfterMs = result.retryAfterMs
      }
      return unavailable satisfies OfflineSessionResult
    }
    default:
      return yield* Effect.die(unexpectedStatus(result))
  }
})

const reportUnauthorized = Effect.fnUntraced(function* (c: Context, session: Session) {
  const issued = readIssued(session)
  if (!issued?.tokenFp) {
    return yield* invalid(
      new Error(`${NAME}: reportUnauthorized needs a session with an access token loaded from this storage`),
    )
  }
  const shop = yield* requireShop(c, session.shop, 'reportUnauthorized')
  yield* callIn(c, shop, (stub) => stub.reportUnauthorized({ shop, tokenFp: issued.tokenFp }))
})

export type InvalidateAndRefreshAnswer =
  | { status: 'refreshed'; session: Session }
  | { status: 'ignored_stale' }
  | Extract<InvalidateAndRefreshResult, { status: 'failed' }>

const invalidateAndRefresh = Effect.fnUntraced(function* (c: Context, shop: string, failedAccessToken?: string) {
  const canonical = yield* requireShop(c, shop, 'invalidateAndRefresh')
  const input: InvalidateAndRefreshInput = strip({ shop: canonical, failedAccessToken })
  const result: InvalidateAndRefreshResult = yield* callIn(c, canonical, (stub) => stub.invalidateAndRefresh(input))
  if (result.status === 'refreshed') {
    return {
      status: 'refreshed',
      session: issueSession(canonical, result.session, result.tokenFp),
    } satisfies InvalidateAndRefreshAnswer
  }
  return result satisfies InvalidateAndRefreshAnswer
})

const deleteShop = Effect.fnUntraced(function* (c: Context, shop: string, options: DeleteShopOptions) {
  const canonical = yield* requireShop(c, shop, 'deleteShop')
  let uninstalledAt: number | undefined
  if (options.uninstalledAt !== undefined) {
    uninstalledAt = toMs(options.uninstalledAt)
    // Finite epoch ms is accepted too, as it always was (JS callers pass `Date.parse(...)`).
    if (uninstalledAt === undefined) {
      return yield* invalid(new TypeError(`${NAME}: deleteShop uninstalledAt must be a valid Date`))
    }
  }
  const { status } = yield* destroyShop(c, canonical, uninstalledAt)
  return { status } satisfies DeleteShopResult
})

const describeShop = (c: Context, shop: string) =>
  requireShop(c, shop, 'describe').pipe(
    Effect.flatMap((canonical) => callIn(c, canonical, (stub) => stub.describe({ shop: canonical }))),
  )

const rollover = Effect.fnUntraced(function* (c: Context, shop: string, options: RolloverOptions) {
  const canonical = yield* requireShop(c, shop, 'rollover')
  const obtainedBefore = toMs(options?.obtainedBefore)
  if (!Predicate.isDate(options?.obtainedBefore) || obtainedBefore === undefined) {
    return yield* invalid(new TypeError(`${NAME}: rollover obtainedBefore must be a valid Date`))
  }
  return yield* callIn(c, canonical, (stub) => stub.rollover({ shop: canonical, obtainedBefore }))
})

/**
 * Shopify `SessionStorage` backed by one Durable Object per shop. Offline sessions only. Implements the
 * interface structurally, so the Shopify app library keeps this class's type (and its extra methods) on
 * `shopify.sessionStorage`.
 */
export class DurableObjectSessionStorage {
  private readonly context: Context

  constructor(options: DurableObjectSessionStorageOptions) {
    this.context = contextFor(options)
  }

  storeSession(session: Session): Promise<boolean> {
    return runFleet(storeSession(this.context, session))
  }

  loadSession(id: string): Promise<Session | undefined> {
    return runFleet(loadSession(this.context, id))
  }

  deleteSession(id: string): Promise<boolean> {
    const shop = shopFromOfflineId(id, this.context.shopOptions)
    return runFleet(shop ? destroyShop(this.context, shop).pipe(Effect.as(true)) : Effect.succeed(true))
  }

  deleteSessions(ids: Array<string>): Promise<boolean> {
    const shops = new Set<string>()
    for (const id of ids) {
      const shop = shopFromOfflineId(id, this.context.shopOptions)
      if (shop) {
        shops.add(shop)
      }
    }
    return runFleet(
      Effect.forEach(shops, (shop) => destroyShop(this.context, shop), {
        concurrency: 8,
        discard: true,
      }).pipe(Effect.as(true)),
    )
  }

  findSessionsByShop(shop: string): Promise<Array<Session>> {
    const canonical = canonicalShop(shop, this.context.shopOptions)
    if (!canonical) {
      return Promise.resolve([])
    }
    return runFleet(
      loadSession(this.context, offlineId(canonical)).pipe(
        Effect.map((session) => (session?.accessToken ? [session] : [])),
      ),
    )
  }

  /** The shop's offline session for app code (jobs, queues), with the reason when there is none. */
  loadOfflineSession(shop: string, options: LoadOfflineSessionOptions = {}): Promise<OfflineSessionResult> {
    return runFleet(loadOfflineSession(this.context, shop, options))
  }

  /** Tells the shop's object that Shopify answered 401 to the access token of a session this storage issued. */
  reportUnauthorized(session: Session): Promise<void> {
    return runFleet(reportUnauthorized(this.context, session))
  }

  /**
   * App-token primary mode (DESIGN.md §6.11): after an Admin API `401`, evict the cached token if it still matches and
   * mint a replacement to replay the request with.
   */
  invalidateAndRefresh(shop: string, failedAccessToken?: string): Promise<InvalidateAndRefreshAnswer> {
    return runFleet(invalidateAndRefresh(this.context, shop, failedAccessToken))
  }

  /** Deletes the shop's session, unless a pair obtained after `uninstalledAt` shows the shop reinstalled. */
  deleteShop(shop: string, options: DeleteShopOptions = {}): Promise<DeleteShopResult> {
    return runFleet(deleteShop(this.context, shop, options))
  }

  /**
   * Replaces the shop's credentials now (refresh, or migrate a legacy token when migration is on) unless they were
   * obtained at or after `obtainedBefore`, and waits for Shopify's answer. Fleets go through `rolloverShops`.
   */
  rollover(shop: string, options: RolloverOptions): Promise<RolloverResult> {
    return runFleet(rollover(this.context, shop, options))
  }

  /** A non-secret view of the shop's record. */
  describe(shop: string): Promise<ShopSessionStatus> {
    return runFleet(describeShop(this.context, shop))
  }
}

const asRpc = <A>(effect: Effect.Effect<A, RpcError>): Effect.Effect<A, RpcError> =>
  effect.pipe(Effect.catchDefect((cause) => Effect.fail(new RpcError({ cause }))))

function contextFor(options: DurableObjectSessionStorageOptions): Context {
  if (!options?.namespace) {
    throw new TypeError(`${NAME}: options.namespace is required`)
  }
  return {
    namespace: options.namespace,
    locationHint: options.locationHint ?? DEFAULT_LOCATION_HINT,
    shopOptions: { allowMyshopifyIo: options.allowMyshopifyIo === true },
  }
}

/**
 * The adapter's `describe` and `rollover` as Effects, for fleet code already running one (rotation). Every failure,
 * an invalid argument included, is an RpcError carrying the error the Promise method would reject with.
 */
export function shopCalls(options: DurableObjectSessionStorageOptions) {
  const c = contextFor(options)
  return {
    describe: (shop: string) => asRpc(describeShop(c, shop)),
    rollover: (shop: string, options: RolloverOptions) => asRpc(rollover(c, shop, options)),
  }
}

/**
 * Builds the library's Session and tags it with the fingerprint of the token it carries, so a write-back
 * (app code, or the library's invalidateAccessToken) is told apart from a new exchange. Tokenless sessions
 * get an empty fingerprint: still recognised as issued, but matching no stored token.
 */
function issueSession(
  shop: string,
  fields: { scope?: string; accessToken?: string; expires?: number },
  tokenFp: string,
): Session {
  const params: ShopifySessionParams = { id: offlineId(shop), shop, state: '', isOnline: false }
  if (fields.scope !== undefined) {
    params.scope = fields.scope
  }
  if (fields.accessToken) {
    params.accessToken = fields.accessToken
  }
  if (isFiniteNumber(fields.expires)) {
    params.expires = new Date(fields.expires)
  }
  const session = new Session(params)
  const tag: IssuedTag = { tokenFp }
  Object.defineProperty(session, ISSUED, { value: tag, enumerable: false, configurable: true })
  return session
}

function readIssued(session: Session): IssuedTag | undefined {
  const tag = Predicate.hasProperty(session, ISSUED) ? session[ISSUED] : undefined
  return Predicate.hasProperty(tag, 'tokenFp') && Predicate.isString(tag.tokenFp) ? { tokenFp: tag.tokenFp } : undefined
}

/** A structured-clone-safe copy: Session instances can't cross RPC. */
function toSessionParams(shop: string, session: Session): SessionParams {
  return strip({
    shop,
    isOnline: false,
    scope: session.scope ? String(session.scope) : undefined,
    accessToken: session.accessToken || undefined,
    expires: toMs(session.expires),
    refreshToken: session.refreshToken || undefined,
    refreshTokenExpires: toMs(session.refreshTokenExpires),
  }) satisfies SessionParams
}

function toMs(value: unknown): number | undefined {
  const ms = Predicate.isDate(value) ? value.getTime() : value
  return isFiniteNumber(ms) ? ms : undefined
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function unexpectedStatus(result: unknown): Error {
  const status = Predicate.hasProperty(result, 'status') ? result.status : undefined
  return new Error(`${NAME}: unexpected getSession status ${typeof status === 'string' ? status : typeof status}`)
}
