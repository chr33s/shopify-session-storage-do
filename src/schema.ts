// The package's data, as Schemas: the stored record, the RPC contract and the token endpoint's classified result.
// `types.ts` derives every type from these. The core checks RPC inputs against them before use, and records against
// `ShopRecord` on every read and write. Optional fields accept `undefined` (structured clone keeps it). DESIGN.md §4–§5.

import { Schema } from 'effect'

const Epoch = Schema.Finite.annotate({ description: 'ms epoch' })

// ---------------------------------------------------------------------------
// Record

// Schema.Uint8Array with a tag check rather than instanceof, so a Uint8Array from another realm still counts. Its
// annotations (representation, JSON codec) come along, so arbitraries and codecs still derive.
export const Bytes = Schema.declare(
  (value: unknown): value is Uint8Array =>
    ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]',
  Schema.Uint8Array.ast.annotations,
)

/** AES-256-GCM ciphertext with the id of the key that sealed it. AAD is `${shop}|${field}`. */
export const Sealed = Schema.Struct({ kid: Schema.String, iv: Bytes, ct: Bytes })

export const SealedField = Schema.Literals(['token', 'refresh', 'alternate', 'fallback'])

export const TokenSource = Schema.Literals(['exchange', 'refresh', 'migrate', 'import', 'legacy_exchange', 'app_token'])

export const NeedsReauthReason = Schema.Literals([
  'refresh_rejected',
  'legacy_rejected',
  'no_refresh_token',
  'app_token_rejected',
])

export const FailureKind = Schema.Literals(['transient', 'shop_unavailable', 'configuration'])

/**
 * How application-only tokens are used when `appTokenKey` is configured.
 * - `fallback` (default): mint only for `caller: 'app'` while the refresh-token chain can't produce a token (§6.10).
 * - `primary`: the object is an app-token cache; `loadSession` mints via `client_credentials` and ignores stored
 *   refresh tokens (DESIGN.md §6.11).
 */
export const AppTokenMode = Schema.Literals(['fallback', 'primary'])

export const FallbackToken = Schema.Struct({
  token: Sealed,
  tokenFp: Schema.String,
  expires: Epoch,
  scope: Schema.optional(Schema.String),
  /** `kid` of the signing key whose assertion minted it. */
  kid: Schema.String,
  /** When the mint was sent; with `expires`, the token's lifetime. */
  obtainedAt: Epoch,
})

export const Alternate = Schema.Struct({
  refresh: Sealed,
  fp: Schema.String,
  /** That exchange's access-token expiry, which decides what the cap drops. */
  expires: Schema.optional(Epoch),
})

export const RecordFailures = Schema.Struct({
  count: Schema.Finite,
  kind: FailureKind,
  code: Schema.String,
  since: Epoch,
  retryAt: Epoch,
  /** Send time of the first ambiguous attempt in this failure episode. */
  ambiguousSince: Schema.optional(Epoch),
  credFp: Schema.String,
  /** `${kind}:${code}` last reported, so each transition is reported once. */
  reported: Schema.optional(Schema.String),
})

export const ShopRecord = Schema.Struct({
  v: Schema.Literal(1),
  shop: Schema.String,
  scope: Schema.optional(Schema.String),
  /** Access token, or the legacy non-expiring token. */
  token: Schema.optional(Sealed),
  tokenFp: Schema.optional(Schema.String),
  /** Absent together with `refresh` means `token` is a legacy token. */
  expires: Schema.optional(Epoch),
  /**
   * Primary app-token cache only: renew window start, jittered 180–480 s before `expires` so fleet renewals spread
   * out.
   */
  renewAfter: Schema.optional(Epoch),
  /** `kid` of the key that minted the primary app token; with `strictSigningKid`, a mismatch remints at once. */
  signingKid: Schema.optional(Schema.String),
  refresh: Schema.optional(Sealed),
  refreshFp: Schema.optional(Schema.String),
  refreshExpires: Schema.optional(Epoch),
  source: Schema.optional(TokenSource),
  /** When the current token (pair) was obtained or imported. */
  pairObtainedAt: Epoch,
  /** `expires` of the exchange or import that started the current refresh chain. */
  chainOriginExpires: Schema.optional(Epoch),
  /** Refresh tokens of exchange pairs that lost to the current one; newest first, at most 5. */
  alternates: Schema.optional(Schema.Array(Alternate)),
  /** A 401 was reported for the current access token. */
  tokenInvalid: Schema.optional(Schema.Boolean),
  /** Quarantine: sealed fields are kept but never served. */
  needsReauth: Schema.optional(Schema.Struct({ since: Epoch, reason: NeedsReauthReason, credFp: Schema.String })),
  /** Send time of the earliest token call whose outcome isn't stored. Written before the call is sent. */
  attemptSince: Schema.optional(Epoch),
  failures: Schema.optional(RecordFailures),
  /**
   * An app token minted while the chain can't produce one (DESIGN.md §6.10). Never changes the chain; every write
   * that replaces the chain's tokens drops it.
   */
  fallback: Schema.optional(FallbackToken),
  /**
   * Shopify rejected a mint for this chain under this key: no mint until the key or chain changes (chain replacements
   * drop it) or `retryAt` passes. Repeats hold longer, up to a day; `first` dates the episode. Records predating
   * `retryAt` hold a day.
   */
  mintRejected: Schema.optional(
    Schema.Struct({
      kid: Schema.String,
      since: Epoch,
      first: Schema.optional(Epoch),
      count: Schema.optional(Schema.Finite),
      retryAt: Schema.optional(Epoch),
    }),
  ),
  /**
   * App tokens minted for this shop, newest first (at most 48). Kept across chain replacements so an old app token
   * written back is never taken for an exchange.
   */
  appTokenFps: Schema.optional(Schema.Array(Schema.String)),
})

/** The alarm handler's consecutive failures and when one was last reported. */
export const AlarmErrors = Schema.Struct({ count: Schema.Finite, reportedAt: Schema.optional(Epoch) })

// ---------------------------------------------------------------------------
// RPC contract (plain, structured-clone-safe values only)

/** A session as it crosses RPC. Dates are ms epochs. */
export const SessionParams = Schema.Struct({
  shop: Schema.String,
  isOnline: Schema.optional(Schema.Boolean),
  scope: Schema.optional(Schema.String),
  accessToken: Schema.optional(Schema.String),
  expires: Schema.optional(Schema.Finite),
  refreshToken: Schema.optional(Schema.String),
  refreshTokenExpires: Schema.optional(Schema.Finite),
})

/** Attached by the adapter to sessions it hands out (under `ISSUED`). */
export const IssuedTag = Schema.Struct({ tokenFp: Schema.String })

const ShopInput = { shop: Schema.String }

export const GetSessionInput = Schema.Struct({
  ...ShopInput,
  minValidityMs: Schema.optional(Schema.Finite),
  /** 'library' = loadSession (the Shopify library); 'app' = loadOfflineSession. */
  caller: Schema.Literals(['library', 'app']),
})

export const TokenlessReason = Schema.Literals(['token_endpoint', 'unreadable', 'legacy_unusable', 'import_failed'])

export const ServedSession = Schema.Struct({
  shop: Schema.String,
  scope: Schema.optionalKey(Schema.String),
  accessToken: Schema.String,
  expires: Schema.optionalKey(Epoch),
})

export const GetSessionResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal('ok'),
    session: ServedSession,
    tokenFp: Schema.String,
    /** An application-only token (caller 'app' in fallback mode, every caller in primary mode). */
    source: Schema.optionalKey(Schema.Literal('app_token')),
  }),
  Schema.Struct({ status: Schema.Literal('none') }),
  Schema.Struct({ status: Schema.Literal('needs_reauth'), since: Epoch, reason: NeedsReauthReason }),
  Schema.Struct({
    status: Schema.Literal('tokenless'),
    reason: TokenlessReason,
    scope: Schema.optionalKey(Schema.String),
    expires: Schema.optionalKey(Epoch),
    retryAfterMs: Schema.optionalKey(Schema.Finite),
  }),
])

export const PutSessionInput = Schema.Struct({
  ...ShopInput,
  session: SessionParams,
  issued: Schema.optional(IssuedTag),
})
export const PutSessionResult = Schema.Struct({ status: Schema.Literals(['stored', 'merged', 'ignored_stale']) })

export const ReportUnauthorizedInput = Schema.Struct({ ...ShopInput, tokenFp: Schema.String })
export const ReportUnauthorizedResult = Schema.Struct({ status: Schema.Literals(['marked', 'ignored_stale']) })

/**
 * After an Admin API 401, evict the cached app token and mint a replacement (DESIGN.md §6.11). With
 * `failedAccessToken`, remints only if it still matches the cache (another request may have refreshed it).
 */
export const InvalidateAndRefreshInput = Schema.Struct({
  ...ShopInput,
  failedAccessToken: Schema.optional(Schema.String),
})
export const InvalidateAndRefreshResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal('refreshed'), session: ServedSession, tokenFp: Schema.String }),
  Schema.Struct({ status: Schema.Literal('ignored_stale') }),
  Schema.Struct({
    status: Schema.Literal('failed'),
    kind: Schema.Literals(['transient', 'shop_unavailable', 'configuration', 'terminal']),
    code: Schema.String,
  }),
])

export const DestroyInput = Schema.Struct({ ...ShopInput, uninstalledAt: Schema.optional(Schema.Finite) })
export const DestroyResult = Schema.Struct({ status: Schema.Literals(['deleted', 'kept_newer_install']) })

export const ImportLegacyInput = Schema.Struct(ShopInput)
export const ImportLegacyResult = Schema.Struct({
  status: Schema.Literals(['imported', 'already_present', 'none', 'invalid']),
})

export const RolloverInput = Schema.Struct({
  ...ShopInput,
  /** A pair obtained from Shopify at or after it is current and is left alone. */
  obtainedBefore: Schema.Finite,
})

export const RolloverSkipReason = Schema.Literals(['migration_off', 'unreadable', 'no_refresh_token'])

export const RolloverResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal('rolled'), source: Schema.Literals(['refresh', 'migrate', 'app_token']) }),
  Schema.Struct({ status: Schema.Literal('current') }),
  Schema.Struct({ status: Schema.Literal('none') }),
  /** Shopify rejected the shop's credentials just now; the record is quarantined. */
  Schema.Struct({ status: Schema.Literal('rejected'), reason: NeedsReauthReason }),
  /** Quarantined earlier under the same credentials, so not retried. */
  Schema.Struct({ status: Schema.Literal('needs_reauth'), since: Epoch, reason: NeedsReauthReason }),
  Schema.Struct({ status: Schema.Literal('failed'), kind: FailureKind, code: Schema.String, retryAt: Epoch }),
  Schema.Struct({ status: Schema.Literal('skipped'), reason: RolloverSkipReason }),
])

export const DescribeInput = Schema.Struct(ShopInput)

/** Non-secret view of a shop's record. */
export const ShopSessionStatus = Schema.Struct({
  shop: Schema.String,
  exists: Schema.Boolean,
  state: Schema.Literals(['none', 'ok', 'legacy', 'needs_reauth', 'unreadable', 'failing']),
  source: Schema.optionalKey(TokenSource),
  scope: Schema.optionalKey(Schema.String),
  accessTokenExpiresAt: Schema.optionalKey(Epoch),
  refreshTokenExpiresAt: Schema.optionalKey(Epoch),
  pairObtainedAt: Schema.optionalKey(Epoch),
  tokenInvalid: Schema.optionalKey(Schema.Boolean),
  /** A token call was sent and its outcome isn't stored yet (in flight, or lost with an instance). */
  attemptPending: Schema.optionalKey(Schema.Boolean),
  alternates: Schema.optionalKey(Schema.Finite),
  kids: Schema.optionalKey(Schema.Array(Schema.String)),
  needsReauth: Schema.optionalKey(Schema.Struct({ since: Epoch, reason: NeedsReauthReason })),
  failures: Schema.optionalKey(
    Schema.Struct({
      count: Schema.Finite,
      kind: FailureKind,
      code: Schema.String,
      since: Epoch,
      retryAt: Epoch,
      ambiguous: Schema.Boolean,
    }),
  ),
  /** The stored application-only fallback token, if any (it may have expired). */
  fallback: Schema.optionalKey(Schema.Struct({ kid: Schema.String, expires: Epoch })),
  /** A mint Shopify rejected under this signing key; none is tried before `retryAt` unless the key or chain changes. */
  mintRejected: Schema.optionalKey(Schema.Struct({ kid: Schema.String, since: Epoch, retryAt: Epoch })),
  /** Primary app-token cache: when the renew window opens. */
  renewAfter: Schema.optionalKey(Epoch),
  /** Primary app-token cache: `kid` that minted the stored token. */
  signingKid: Schema.optionalKey(Schema.String),
  nextAlarmAt: Schema.optionalKey(Schema.NullOr(Epoch)),
  /** The live keyring's kids, current first: what the object seals and opens with now. Not secret. */
  keyring: Schema.Struct({ kids: Schema.Array(Schema.String) }),
  /** The live credential fingerprint (apiKey + apiSecretKey, DESIGN.md §5). Not secret. */
  credentials: Schema.Struct({ credFp: Schema.String }),
})

// ---------------------------------------------------------------------------
// Token endpoint

export const TokenCallOutcome = Schema.Literals([
  'success',
  'terminal',
  'transient',
  'shop_unavailable',
  'configuration',
])

export const TokenCallResult = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal('success'),
    /** When the request was sent. */
    sentAt: Epoch,
    accessToken: Schema.String,
    /** Seconds, as Shopify sends it. */
    expiresIn: Schema.optionalKey(Schema.Finite),
    refreshToken: Schema.optionalKey(Schema.String),
    /** Seconds, as Shopify sends it. */
    refreshTokenExpiresIn: Schema.optionalKey(Schema.Finite),
    scope: Schema.optionalKey(Schema.String),
    /** Names of expected fields that were missing or invalid. */
    missing: Schema.Array(Schema.String),
    requestId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    outcome: Schema.Literals(['terminal', 'transient', 'shop_unavailable', 'configuration']),
    sentAt: Epoch,
    /** Shopify could have processed the request (timeout, fetch exception, 5xx, unparseable 2xx). */
    ambiguous: Schema.Boolean,
    status: Schema.optionalKey(Schema.Finite),
    /** OAuth `error` code, or a fixed internal code such as 'timeout', 'network', 'http_502', 'redirect'. */
    code: Schema.String,
    requestId: Schema.optionalKey(Schema.String),
    retryAfterMs: Schema.optionalKey(Schema.Finite),
  }),
])

/** A non-secret report context. */
export const ReportContext = Schema.Struct({
  shop: Schema.String,
  /** e.g. 'refresh', 'migrate', 'mint', 'import', 'alarm', 'unreadable', 'put', 'config' */
  op: Schema.String,
  kind: Schema.String,
  code: Schema.String,
  status: Schema.optionalKey(Schema.Finite),
  requestId: Schema.optionalKey(Schema.String),
  count: Schema.optionalKey(Schema.Finite),
})

// ---------------------------------------------------------------------------
// Types

export type Sealed = typeof Sealed.Type
export type SealedField = typeof SealedField.Type
export type TokenSource = typeof TokenSource.Type
export type NeedsReauthReason = typeof NeedsReauthReason.Type
export type FailureKind = typeof FailureKind.Type
export type AppTokenMode = typeof AppTokenMode.Type
export type FallbackToken = typeof FallbackToken.Type
export type Alternate = typeof Alternate.Type
export type RecordFailures = typeof RecordFailures.Type
export type ShopRecord = typeof ShopRecord.Type
export type AlarmErrors = typeof AlarmErrors.Type
export type SessionParams = typeof SessionParams.Type
export type IssuedTag = typeof IssuedTag.Type
export type GetSessionInput = typeof GetSessionInput.Type
export type TokenlessReason = typeof TokenlessReason.Type
export type ServedSession = typeof ServedSession.Type
export type GetSessionResult = typeof GetSessionResult.Type
export type PutSessionInput = typeof PutSessionInput.Type
export type PutSessionResult = typeof PutSessionResult.Type
export type ReportUnauthorizedInput = typeof ReportUnauthorizedInput.Type
export type ReportUnauthorizedResult = typeof ReportUnauthorizedResult.Type
export type InvalidateAndRefreshInput = typeof InvalidateAndRefreshInput.Type
export type InvalidateAndRefreshResult = typeof InvalidateAndRefreshResult.Type
export type DestroyInput = typeof DestroyInput.Type
export type DestroyResult = typeof DestroyResult.Type
export type ImportLegacyInput = typeof ImportLegacyInput.Type
export type ImportLegacyResult = typeof ImportLegacyResult.Type
export type RolloverInput = typeof RolloverInput.Type
export type RolloverSkipReason = typeof RolloverSkipReason.Type
export type RolloverResult = typeof RolloverResult.Type
export type DescribeInput = typeof DescribeInput.Type
export type ShopSessionStatus = typeof ShopSessionStatus.Type
export type TokenCallOutcome = typeof TokenCallOutcome.Type
export type TokenCallResult = typeof TokenCallResult.Type
export type ReportContext = typeof ReportContext.Type
