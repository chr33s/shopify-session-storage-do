// Shopify's token endpoint over Effect's HttpClient: the chain's refresh and migration, and the application-only
// grant. Every call resolves to a classified `TokenCallResult`, never an error (DESIGN §2, §6.4). The core uses the
// Effect endpoints as services; `createTokenClient` and `createAppTokenClient` are Promise façades for the scripts.

import { Clock, Effect, Layer, Option, Predicate, Result, Schema } from 'effect'
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import type { Headers } from 'effect/http'

import { SignError } from './app-token.js'
import type { AssertionSigner, Signer } from './app-token.js'
import { strip } from './core/record.js'
import { hostClockService } from './services/clock.js'
import { AppTokens, Tokens } from './services/tokens.js'
import { canonicalShop } from './shop.js'
import type { AppTokenClient, TokenCallResult, TokenClient } from './types.js'

export type EndpointOptions = {
  /** Covers sending the request and reading the whole response. */
  timeoutMs?: number
  allowMyshopifyIo?: boolean
}

export type TokenClientOptions = EndpointOptions & {
  apiKey: string
  apiSecretKey: string
  /** Defaults to the global `fetch`, looked up on every call. */
  fetch?: typeof fetch
  now?: () => number
}

export type AppTokenClientOptions = Omit<TokenClientOptions, 'apiSecretKey'> & { signer: AssertionSigner }

type Grant = 'refresh' | 'migrate' | 'mint'
type SuccessResult = Extract<TokenCallResult, { outcome: 'success' }>
type FailureResult = Exclude<TokenCallResult, { outcome: 'success' }>
type FailureDetails = { ambiguous?: boolean; status?: number; requestId?: string; retryAfterMs?: number }
type TokenRequest = { body: string; contentType: string }
/** Builds the request at its send time, so an assertion is signed for the moment it goes out. */
type Build = (now: number) => Effect.Effect<TokenRequest, SignError>

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_RETRY_AFTER_MS = 10 * 60_000
const TOKEN_PATH = '/admin/oauth/access_token'
const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange'
const OFFLINE_ACCESS_TOKEN = 'urn:shopify:params:oauth:token-type:offline-access-token'
const JWT_BEARER_ASSERTION = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
// Dead refresh token: 401 `invalid_grant` (observed 2026-11), `invalid_request` on older answers. Bad client
// credentials get 400, so these 401s are safe to treat as terminal; any other 401 falls through to configuration,
// which holds the chain rather than retiring it.
const REFRESH_TERMINAL_ERRORS = new Set(['invalid_grant', 'invalid_request'])
const MIGRATE_TERMINAL_ERRORS = new Set(['invalid_subject_token', 'invalid_requested_token_type'])
const SHOP_UNAVAILABLE_STATUSES = new Set([402, 404, 423])
// Only short machine codes make it into results; anything else could be free text from the body.
const OAUTH_ERROR = /^[a-z_]{1,64}$/
const REQUEST_ID = /^[\w.:-]{1,128}$/
const NUMERIC = /^\s*\d+(?:\.\d+)?\s*$/

/**
 * The HttpClient for credential requests: `fetch` (the global, looked up on every call, unless one is given) called
 * as a plain function, since Workers' fetch throws "Illegal invocation" when `this` is some other object.
 */
export function tokenTransport(custom?: typeof fetch): Layer.Layer<HttpClient.HttpClient> {
  const doFetch: typeof fetch = (input, init) => {
    // FetchHttpClient passes a URL; the URL goes over as the string it always was.
    const target = typeof input === 'string' || 'url' in input ? input : input.href
    return custom ? custom(target, init) : fetch(target, init)
  }
  return FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(FetchHttpClient.Fetch, doFetch),
        // The body carries the client secret or a signed assertion: never follow a redirect with it.
        Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'manual' }),
        // No spans and no trace headers on a credentials request.
        Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
      ),
    ),
  )
}

/** The chain's token calls for one app (refresh and migrate), as the Tokens service. */
export const tokenEndpoint = Effect.fnUntraced(function* (
  options: EndpointOptions & { apiKey: string; apiSecretKey: string },
) {
  const { apiKey, apiSecretKey } = options
  if (!isPresent(apiKey) || !isPresent(apiSecretKey)) {
    return yield* Effect.die(new Error('createTokenClient: apiKey and apiSecretKey must be non-empty strings'))
  }
  const send = yield* makeSender('createTokenClient', options)
  const call = (grant: 'refresh' | 'migrate', shop: string, credential: string) =>
    send(
      grant,
      shop,
      () =>
        Effect.succeed({
          contentType: 'application/json',
          body: JSON.stringify(
            grant === 'refresh'
              ? {
                  client_id: apiKey,
                  client_secret: apiSecretKey,
                  grant_type: 'refresh_token',
                  refresh_token: credential,
                }
              : {
                  client_id: apiKey,
                  client_secret: apiSecretKey,
                  grant_type: TOKEN_EXCHANGE_GRANT,
                  subject_token: credential,
                  subject_token_type: OFFLINE_ACCESS_TOKEN,
                  requested_token_type: OFFLINE_ACCESS_TOKEN,
                  expiring: '1',
                },
          ),
        }),
      credential,
    )
  return Tokens.of({
    refresh: (shop, refreshToken) => call('refresh', shop, refreshToken),
    migrate: (shop, legacyToken) => call('migrate', shop, legacyToken),
  })
})

/** JS callers can pass anything: the signer must have a `sign` function. (Already typed as one, so no narrowing.) */
const hasSign = <S>(signer: S): boolean => Predicate.hasProperty(signer, 'sign') && Predicate.isFunction(signer.sign)

/**
 * The application-only token grant (DESIGN.md §6.10): client credentials with a signed client assertion and no
 * client secret, form-encoded. Every call signs a new assertion. As the AppTokens service.
 */
export const appTokenEndpoint = Effect.fnUntraced(function* (
  options: EndpointOptions & { apiKey: string; signer: Signer },
) {
  const { apiKey, signer } = options
  if (!isPresent(apiKey)) {
    return yield* Effect.die(new Error('createAppTokenClient: apiKey must be a non-empty string'))
  }
  if (!hasSign(signer)) {
    return yield* Effect.die(new Error('createAppTokenClient: signer is required'))
  }
  const send = yield* makeSender('createAppTokenClient', options)
  return AppTokens.of({
    kid: signer.kid,
    mint: (shop) =>
      send('mint', shop, (now) =>
        signer.sign(shop, now).pipe(
          Effect.map((assertion) => ({
            contentType: 'application/x-www-form-urlencoded',
            body: new URLSearchParams({
              grant_type: 'client_credentials',
              client_id: apiKey,
              client_assertion_type: JWT_BEARER_ASSERTION,
              client_assertion: assertion,
            }).toString(),
          })),
        ),
      ),
  })
})

/**
 * Builds an endpoint for a Promise caller and runs its calls, with `now` as the clock when given. The endpoint
 * captures its HttpClient when built, so nothing is kept alive between calls (no runtime to dispose).
 */
function runner(options: Pick<TokenClientOptions, 'fetch' | 'now'>) {
  const clock = options.now ? hostClockService(options.now) : undefined
  return {
    build: <A>(endpoint: Effect.Effect<A, never, HttpClient.HttpClient>): A =>
      Effect.runSync(Effect.provide(endpoint, tokenTransport(options.fetch))),
    run: <A>(call: Effect.Effect<A>): Promise<A> =>
      Effect.runPromise(clock ? Effect.provideService(call, Clock.Clock, clock) : call),
  }
}

/** tokenEndpoint for a Promise caller (the operator scripts). Throws on bad options; calls never reject. */
export function createTokenClient(options: TokenClientOptions): TokenClient {
  const { build, run } = runner(options)
  const endpoint = build(tokenEndpoint(options))
  return {
    refresh: (shop, refreshToken) => run(endpoint.refresh(shop, refreshToken)),
    migrate: (shop, legacyToken) => run(endpoint.migrate(shop, legacyToken)),
  }
}

/** appTokenEndpoint for a Promise caller (the operator scripts), with a Promise signer. */
export function createAppTokenClient(options: AppTokenClientOptions): AppTokenClient {
  const { signer } = options
  if (!hasSign(signer)) {
    throw new Error('createAppTokenClient: signer is required')
  }
  const { build, run } = runner(options)
  const endpoint = build(
    appTokenEndpoint({
      ...options,
      signer: {
        kid: signer.kid,
        sign: (shop, now) =>
          Effect.tryPromise({ try: () => signer.sign(shop, now), catch: (cause) => new SignError({ cause }) }),
      },
    }),
  )
  return { kid: endpoint.kid, mint: (shop) => run(endpoint.mint(shop)) }
}

type Send = (grant: Grant, shop: string, build: Build, credential?: string) => Effect.Effect<TokenCallResult>

/** One POST to the shop's token endpoint under a timeout, classified. Never fails. */
const makeSender = Effect.fnUntraced(function* (name: string, options: EndpointOptions) {
  const { allowMyshopifyIo = false } = options
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Predicate.isNumber(timeoutMs) || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return yield* Effect.die(new Error(`${name}: timeoutMs must be a positive finite number`))
  }
  const client = yield* HttpClient.HttpClient
  const send: Send = (grant, shop, build, credential) =>
    exchange(grant, shop, build, credential, { allowMyshopifyIo, timeoutMs }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    )
  return send
})

type SendOptions = { allowMyshopifyIo: boolean; timeoutMs: number }

type Progress = { phase: Phase }

/** Where a call that ran out of time had got to: no response yet, or reading the body of one. */
type Phase =
  | { kind: 'sending' }
  | { kind: 'reading'; status: number; requestId: string | undefined; retryAfter: string | undefined }

const exchange = Effect.fnUntraced(function* (
  grant: Grant,
  shop: string,
  build: Build,
  credential: string | undefined,
  { allowMyshopifyIo, timeoutMs }: SendOptions,
) {
  const url = tokenUrl(shop, allowMyshopifyIo)
  if (url === undefined) {
    return failure('configuration', yield* Clock.currentTimeMillis, 'invalid_shop')
  }
  // Presenting an empty token would come back terminal and quarantine a healthy chain.
  if (grant !== 'mint' && !isPresent(credential)) {
    return failure('configuration', yield* Clock.currentTimeMillis, 'missing_token')
  }
  const built = yield* Clock.currentTimeMillis.pipe(Effect.flatMap(build), Effect.option)
  if (Option.isNone(built)) {
    // Nothing was sent: signing failed, which only a broken key can cause.
    return failure('configuration', yield* Clock.currentTimeMillis, 'sign_failed')
  }
  const request = HttpClientRequest.post(url).pipe(
    HttpClientRequest.setHeader('Accept', 'application/json'),
    HttpClientRequest.setBody(HttpBody.raw(built.value.body, { contentType: built.value.contentType })),
  )

  const sentAt = yield* Clock.currentTimeMillis
  const progress: Progress = { phase: { kind: 'sending' } }
  const call = Effect.gen(function* () {
    const sent = yield* HttpClient.execute(request).pipe(Effect.result)
    if (Result.isFailure(sent)) {
      return failure('transient', sentAt, 'network', { ambiguous: true })
    }
    const response = sent.success
    const status = response.status
    const requestId = readRequestId(response.headers)

    if (status === 0 ? webType(response) === 'opaqueredirect' : status >= 300 && status < 400) {
      discardBody(response)
      return failure('configuration', sentAt, 'redirect', { status, requestId })
    }

    const reading: Phase = { kind: 'reading', status, requestId, retryAfter: response.headers['retry-after'] }
    progress.phase = reading
    const text = yield* response.text.pipe(Effect.option)
    if (Option.isNone(text)) {
      return unreadBody(sentAt, reading, 'network', yield* Clock.currentTimeMillis)
    }
    return classify(grant, status, response.headers, text.value, sentAt, requestId, yield* Clock.currentTimeMillis)
  })

  // One deadline for sending and reading, raced rather than only wired to the abort signal, so a fetch or body
  // stream that ignores the abort can't hang the caller.
  const result = yield* call.pipe(Effect.timeoutOption(timeoutMs))
  if (Option.isSome(result)) {
    return result.value
  }
  const reached = progress.phase
  return reached.kind === 'reading'
    ? unreadBody(sentAt, reached, 'timeout', yield* Clock.currentTimeMillis)
    : failure('transient', sentAt, 'timeout', { ambiguous: true })
})

/** Without the body the OAuth error is unknown: retry soon instead of quarantining or backing off for hours. */
function unreadBody(
  sentAt: number,
  phase: Extract<Phase, { kind: 'reading' }>,
  code: 'network' | 'timeout',
  now: number,
): FailureResult {
  const { status, requestId, retryAfter } = phase
  return failure('transient', sentAt, code, {
    ambiguous: isSuccess(status) || status >= 500,
    status,
    requestId,
    retryAfterMs: parseRetryAfter(retryAfter, now),
  })
}

function classify(
  grant: Grant,
  status: number,
  headers: Headers.Headers,
  text: string,
  sentAt: number,
  requestId: string | undefined,
  receivedAt: number,
): TokenCallResult {
  const json = parseObject(text)

  if (isSuccess(status)) {
    return (
      parseSuccess(grant, json, sentAt, requestId) ??
      failure('transient', sentAt, 'invalid_response', { ambiguous: true, status, requestId })
    )
  }

  const transient = { status, requestId, retryAfterMs: parseRetryAfter(headers['retry-after'], receivedAt) }
  // A Cloudflare challenge never reached Shopify: not ambiguous, and no verdict on the credentials.
  if (headers['cf-mitigated'] !== undefined || ((status === 403 || status === 429) && looksLikeHtml(headers, text))) {
    return failure('transient', sentAt, 'challenge', transient)
  }

  const error = decodeString(json?.['error'])
  const code = error !== undefined && OAUTH_ERROR.test(error) ? error : `http_${status}`
  if (
    error !== undefined &&
    ((grant === 'refresh' && status === 401 && REFRESH_TERMINAL_ERRORS.has(error)) ||
      (grant === 'migrate' && status === 400 && MIGRATE_TERMINAL_ERRORS.has(error)))
  ) {
    return failure('terminal', sentAt, error, { status, requestId })
  }
  if (status === 408 || status === 429) {
    return failure('transient', sentAt, `http_${status}`, transient)
  }
  if (status >= 500 && status < 600) {
    return failure('transient', sentAt, `http_${status}`, { ...transient, ambiguous: true })
  }
  if (SHOP_UNAVAILABLE_STATUSES.has(status)) {
    return failure('shop_unavailable', sentAt, `http_${status}`, { status, requestId })
  }
  // Undocumented codes: bad assertion, revoked key and uninstalled shop look alike, so other 4xx are terminal for a
  // mint (which never touches the chain).
  if (grant === 'mint' && status >= 400 && status < 500) {
    return failure('terminal', sentAt, code, { status, requestId })
  }
  return failure('configuration', sentAt, code, { status, requestId })
}

function parseSuccess(grant: Grant, json: JsonObject | undefined, sentAt: number, requestId: string | undefined) {
  if (json === undefined) {
    return undefined
  }
  const accessToken = decodeNonEmpty(json['access_token'])
  if (accessToken === undefined) {
    return undefined
  }

  const expiresIn = positiveNumber(json['expires_in'])
  // Application-only tokens come without a refresh token.
  const refreshToken = grant === 'mint' ? undefined : decodeNonEmpty(json['refresh_token'])
  const refreshTokenExpiresIn = grant === 'mint' ? undefined : positiveNumber(json['refresh_token_expires_in'])
  const scope = decodeString(json['scope'])
  const missing = [
    expiresIn === undefined && 'expires_in',
    grant !== 'mint' && refreshToken === undefined && 'refresh_token',
    grant !== 'mint' && refreshTokenExpiresIn === undefined && 'refresh_token_expires_in',
    scope === undefined && 'scope',
  ].filter(Predicate.isString)
  return strip({
    outcome: 'success' as const,
    sentAt,
    accessToken,
    expiresIn,
    refreshToken,
    refreshTokenExpiresIn,
    scope,
    missing,
    requestId,
  }) satisfies SuccessResult
}

function failure(
  outcome: FailureResult['outcome'],
  sentAt: number,
  code: string,
  details: FailureDetails = {},
): FailureResult {
  return strip({
    outcome,
    sentAt,
    ambiguous: details.ambiguous ?? false,
    code,
    status: details.status,
    requestId: details.requestId,
    retryAfterMs: details.retryAfterMs,
  })
}

function tokenUrl(shop: string, allowMyshopifyIo: boolean): string | undefined {
  if (typeof shop !== 'string' || canonicalShop(shop, { allowMyshopifyIo }) !== shop) {
    return undefined
  }
  let url: URL
  try {
    url = new URL(TOKEN_PATH, `https://${shop}`)
  } catch {
    return undefined
  }
  // The body carries the client secret or a signed assertion, so it may only ever go to the shop's own host.
  const exact =
    url.protocol === 'https:' &&
    url.hostname === shop &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === TOKEN_PATH
  return exact ? url.href : undefined
}

/**
 * A token endpoint body: a JSON object (not an array, not a primitive). Each field is checked on its own below, so one
 * malformed field never rejects the others.
 */
const TokenBody = Schema.Struct({
  access_token: Schema.optionalKey(Schema.Unknown),
  expires_in: Schema.optionalKey(Schema.Unknown),
  refresh_token: Schema.optionalKey(Schema.Unknown),
  refresh_token_expires_in: Schema.optionalKey(Schema.Unknown),
  scope: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
})
type JsonObject = typeof TokenBody.Type
const decodeObject = Schema.decodeUnknownOption(Schema.fromJsonString(TokenBody))
const decodeStringOption = Schema.decodeUnknownOption(Schema.String)
const decodeNonEmptyOption = Schema.decodeUnknownOption(Schema.NonEmptyString)

function parseObject(text: string): JsonObject | undefined {
  return Option.getOrUndefined(decodeObject(text))
}

function decodeString(value: unknown): string | undefined {
  return Option.getOrUndefined(decodeStringOption(value))
}

function decodeNonEmpty(value: unknown): string | undefined {
  return Option.getOrUndefined(decodeNonEmptyOption(value))
}

function positiveNumber(value: unknown): number | undefined {
  const n =
    typeof value === 'number' ? value : typeof value === 'string' && NUMERIC.test(value) ? Number(value) : Number.NaN
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/** Delta-seconds or an HTTP date, clamped to [0, 10 min]. */
function parseRetryAfter(value: string | undefined, now: number): number | undefined {
  if (value === undefined) {
    return undefined
  }
  const trimmed = value.trim()
  let ms: number
  if (/^\d+$/.test(trimmed)) {
    ms = Number(trimmed) * 1000
  } else if (/[a-z]/i.test(trimmed)) {
    // Requiring letters keeps Date.parse from reading bare numbers like '1.5' as dates.
    const at = Date.parse(trimmed)
    if (!Number.isFinite(at)) {
      return undefined
    }
    ms = at - now
  } else {
    return undefined
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS)
}

function looksLikeHtml(headers: Headers.Headers, text: string): boolean {
  return /html/i.test(headers['content-type'] ?? '') || /^\s*</.test(text)
}

function readRequestId(headers: Headers.Headers): string | undefined {
  const value = headers['x-request-id']?.trim()
  return value !== undefined && REQUEST_ID.test(value) ? value : undefined
}

/** The fetch Response behind a FetchHttpClient response. */
function webType(response: HttpClientResponse.HttpClientResponse): ResponseType | undefined {
  return Option.getOrUndefined(HttpClientResponse.toWeb(response))?.type
}

/** Releases a body that won't be read. */
function discardBody(response: HttpClientResponse.HttpClientResponse): void {
  try {
    Option.getOrUndefined(HttpClientResponse.toWeb(response))
      ?.body?.cancel()
      .catch(() => {})
  } catch {
    // Already consumed or locked; nothing to release.
  }
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300
}

function isPresent(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim() !== ''
}
