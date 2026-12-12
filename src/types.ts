// Shared contracts between the adapter (Worker side), the Durable Object shell
// and the core. See DESIGN.md for the behaviour behind each type; the data types
// are derived from the Schemas in schema.ts.

import type {
  DescribeInput,
  DestroyInput,
  DestroyResult,
  GetSessionInput,
  GetSessionResult,
  ImportLegacyInput,
  ImportLegacyResult,
  InvalidateAndRefreshInput,
  InvalidateAndRefreshResult,
  PutSessionInput,
  PutSessionResult,
  ReportContext,
  ReportUnauthorizedInput,
  ReportUnauthorizedResult,
  RolloverInput,
  RolloverResult,
  ShopSessionStatus,
  TokenCallResult,
} from './schema.js'

/** Symbol under which the adapter tags every Session it hands out. Not persisted by anything. */
export const ISSUED = Symbol.for('@chr33s/shopify-session-storage-do')

/** Default placement for every shop's object. Must be the same at every call site. */
export const DEFAULT_LOCATION_HINT = 'enam'

/** Default prefix of the registry markers in the registry KV namespace. */
export const DEFAULT_REGISTRY_PREFIX = 'shop-session:'

/** Prefix of legacy KVSessionStorage keys (`offline_<shop>`). */
export const LEGACY_OFFLINE_PREFIX = 'offline_'
/** Legacy KVSessionStorage per-shop id list key prefix (`shop:<shop>`). */
export const LEGACY_SHOP_LIST_PREFIX = 'shop:'

// ---------------------------------------------------------------------------
// Data: types derived from the Schemas in schema.ts

export type {
  Sealed,
  SealedField,
  TokenSource,
  NeedsReauthReason,
  FailureKind,
  AppTokenMode,
  ShopRecord,
  FallbackToken,
  AlarmErrors,
  SessionParams,
  IssuedTag,
  GetSessionInput,
  TokenlessReason,
  GetSessionResult,
  PutSessionInput,
  PutSessionResult,
  ReportUnauthorizedInput,
  ReportUnauthorizedResult,
  InvalidateAndRefreshInput,
  InvalidateAndRefreshResult,
  DestroyInput,
  DestroyResult,
  ImportLegacyInput,
  ImportLegacyResult,
  RolloverInput,
  RolloverSkipReason,
  RolloverResult,
  DescribeInput,
  ShopSessionStatus,
  TokenCallOutcome,
  TokenCallResult,
  ReportContext,
} from './schema.js'

/** Methods every ShopSessions Durable Object exposes over RPC. */
export interface ShopSessionsRpc {
  getSession(input: GetSessionInput): Promise<GetSessionResult>
  putSession(input: PutSessionInput): Promise<PutSessionResult>
  reportUnauthorized(input: ReportUnauthorizedInput): Promise<ReportUnauthorizedResult>
  /** App-token primary mode (§6.11): evict a 401'd cache entry and mint again. */
  invalidateAndRefresh(input: InvalidateAndRefreshInput): Promise<InvalidateAndRefreshResult>
  destroy(input: DestroyInput): Promise<DestroyResult>
  importLegacy(input: ImportLegacyInput): Promise<ImportLegacyResult>
  rollover(input: RolloverInput): Promise<RolloverResult>
  describe(input: DescribeInput): Promise<ShopSessionStatus>
}

// ---------------------------------------------------------------------------
// Structural Cloudflare types (the adapter entry must not depend on workers types)

// Structural platform types: values read through them are parsed where they are used.
// oxlint-disable quality/no-unknown-returns

/** The parts of a DurableObjectNamespace the adapter and backfill use. */
export type ShopSessionsNamespace = {
  idFromName(name: string): unknown
  get(id: never, options?: { locationHint?: string }): unknown
}

/** The parts of a KVNamespace the package uses. */
export type KVNamespaceLike = {
  get(key: string, type: 'json'): Promise<unknown>
  put(key: string, value: string, options?: { metadata?: unknown; expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
  list(options?: {
    prefix?: string
    cursor?: string
    limit?: number
  }): Promise<{ keys: Array<{ name: string }>; list_complete: boolean; cursor?: string }>
}
// oxlint-enable quality/no-unknown-returns

// ---------------------------------------------------------------------------
// Core dependencies (injected; the Durable Object shell provides real ones)

export interface TokenClient {
  refresh(shop: string, refreshToken: string): Promise<TokenCallResult>
  migrate(shop: string, legacyToken: string): Promise<TokenCallResult>
}

/** Private key whose public JWK is registered on the app (Dev Dashboard); signs application-only grant assertions. */
export type AppTokenKey = {
  /** The `kid` of the registered public JWK. */
  kid: string
  /** PKCS#8 PEM, or a private JWK. */
  privateKey: string | JsonWebKey
  alg: 'ES256' | 'RS256'
}

/** Mints application-only access tokens (client credentials grant with a signed client assertion). */
export interface AppTokenClient {
  readonly kid: string
  mint(shop: string): Promise<TokenCallResult>
}

/** A non-secret error passed to `report`. */
export class ShopSessionError extends Error {
  readonly context: ReportContext
  constructor(message: string, context: ReportContext) {
    super(message)
    this.name = 'ShopSessionError'
    this.context = context
  }
}
