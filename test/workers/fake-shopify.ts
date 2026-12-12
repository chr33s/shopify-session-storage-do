// An in-memory Shopify token endpoint with Shopify's rotation rules (DESIGN.md §2), injected as the Durable
// Object's `fetch`. It lives on globalThis so the tests and the objects (same isolate) share one instance.
//
// - A refresh token presented for the first time returns a new pair. It stays usable, and returns that same pair,
//   until the new refresh token is presented; then it is retired.
// - `exchange()` mints a pair the way a library token exchange does and retires every other refresh token of the
//   shop. Exchanges themselves aren't sent over HTTP: tests hand the pair to `putSession`.
// - Migrating a legacy token retires it at once (it is no longer accepted anywhere else); repeating the identical
//   request returns the same pair.
// - Client credentials: an unknown client id answers `400 application_cannot_be_found`, a secret that isn't active
//   `400 invalid_request` (both recorded as calls). Secret rotation: `addSecret()` makes a second secret active
//   alongside the first; every pair is pinned to the secret its request was first sent with (a replay with the other
//   secret returns the same pair, still pinned to the first); `revokeSecret()` kills the access tokens pinned to it,
//   while refresh tokens issued under it still refresh with a secret that is active.
// - The application-only grant (client credentials with a client assertion) checks the assertion against the
//   registered public keys, accepts each `jti` once, and mints a token without a refresh token for an installed shop.
//   A second mint within the minute returns the same token. It doesn't use the client secret, so it keeps working
//   after `revokeSecret()`.
// - Scripted responses, a fixed delay and holds simulate failures, slow calls and lost responses.
import { Schema } from 'effect'

export const API_KEY = 'test-api-key'
export const API_SECRET = 'test-api-secret'
export const ACCESS_TOKEN_LIFETIME_S = 3600
export const REFRESH_TOKEN_LIFETIME_S = 90 * 86_400

export const APP_TOKEN_LIFETIME_S = 3599
/** A second mint with the same key within this long returns the same token. */
export const APP_TOKEN_REUSE_MS = 60_000
/** The test app's signing key (ES256). Test-only: its public half is what the fake registers. */
export const APP_KEY_ID = 'test-app-key-1'
export const APP_PRIVATE_JWK: JsonWebKey = {
  kty: 'EC',
  crv: 'P-256',
  x: 'yYYnfddrOmjQIkcOFk-EmMnZWaJc8Ghe8IsM6ArKEZw',
  y: 'LilmZ5f5qPKg1GYkrvta11fzoT4VRid8jLsXMRagwhY',
  d: 'N4KnrXbfuZ-HwksQ8ThS2tiUAyQwBx9vD_REg47b5Kc',
}

const TOKEN_PATH = '/admin/oauth/access_token'
const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange'
const OFFLINE_ACCESS_TOKEN = 'urn:shopify:params:oauth:token-type:offline-access-token'

// What the fake reads from requests. Every field is optional and untyped: a wrong value is the endpoint's answer to
// give, not a decode failure.
const field = Schema.optionalKey(Schema.Unknown)
const decodeTokenRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      client_id: field,
      client_secret: field,
      grant_type: field,
      refresh_token: field,
      subject_token: field,
      subject_token_type: field,
      requested_token_type: field,
      expiring: field,
    }),
  ),
)
const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ alg: field, kid: field })))
const decodeClaims = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ iss: field, sub: field, aud: field, iat: field, exp: field, jti: field })),
)

export type Pair = {
  accessToken: string
  refreshToken: string
  scope: string
  expiresIn: number
  refreshTokenExpiresIn: number
}

export type Grant = 'refresh' | 'migrate' | 'mint'

export type Call = { shop: string; grant: Grant; presented: string; status: number }

export type Scripted = {
  status: number
  json?: unknown
  text?: string
  headers?: Record<string, string>
  /** Apply the grant first, as if Shopify processed the request and the response was lost. */
  processed?: boolean
}

/**
 * Holds the next call for a shop after Shopify has processed it, until released. Both sides poll a flag rather than
 * share a promise: a promise settled from another context would run the waiter's continuation in that context (the
 * test pool disables cross-request promise handling), and I/O from the wrong context fails.
 */
export class Hold {
  reached = false
  released = false

  release(): void {
    this.released = true
  }

  /** Resolves once the held call has been processed and is waiting. */
  async waitReached(timeoutMs = 5000): Promise<void> {
    await poll(() => this.reached, timeoutMs, 'a held call')
  }
}

type RefreshState = { shop: string; retired: boolean; parent?: string; next?: Pair }
type AppToken = { token: string; mintedAt: number }
type LegacyState = { shop: string; pair?: Pair }

export class FakeShopify {
  readonly calls: Array<Call> = []
  /** Added to every call after it is processed. */
  delayMs = 0
  scope = 'read_products,write_discounts'
  private counter = 0
  private readonly refreshTokens = new Map<string, RefreshState>()
  private readonly legacyTokens = new Map<string, LegacyState>()
  private readonly scripts = new Map<string, Array<Scripted>>()
  private readonly holds = new Map<string, Array<Hold>>()
  private readonly minted = new Map<string, Array<Pair>>()
  /** Active client secrets, oldest first. */
  private secrets: Array<string> = [API_SECRET]
  /** The secret each access token is pinned to. */
  private readonly pins = new Map<string, string>()
  private readonly uninstalled = new Set<string>()
  private readonly revokedKeys = new Set<string>()
  private readonly jtis = new Set<string>()
  private readonly appTokens = new Map<string, Array<string>>()
  private readonly lastAppToken = new Map<string, AppToken>()
  private readonly open = new Map<string, number>()

  reset(): void {
    this.calls.length = 0
    this.secrets = [API_SECRET]
    this.pins.clear()
    this.uninstalled.clear()
    this.revokedKeys.clear()
    this.jtis.clear()
    this.appTokens.clear()
    this.lastAppToken.clear()
    this.open.clear()
    this.delayMs = 0
    this.scope = 'read_products,write_discounts'
    this.refreshTokens.clear()
    this.legacyTokens.clear()
    this.scripts.clear()
    this.holds.clear()
    this.minted.clear()
  }

  /**
   * A library token exchange: a new pair, and every other refresh token of the shop retired. Sent with the newest
   * active secret (the one the app is deployed with), which the pair is pinned to.
   */
  exchange(shop: string): Pair {
    this.retireAll(shop)
    return this.mint(shop, this.secrets.at(-1) ?? API_SECRET)
  }

  /** The merchant rotates the client secret: `secret` is active alongside the current ones until they are revoked. */
  addSecret(secret: string): void {
    this.secrets = [...this.secrets.filter((s) => s !== secret), secret]
  }

  /**
   * Revokes a client secret: requests sent with it are refused and the access tokens pinned to it stop working.
   * Revoking the last active one (an emergency revocation) rotates to a new secret this test Worker doesn't have.
   */
  revokeSecret(secret = API_SECRET): void {
    this.secrets = this.secrets.filter((s) => s !== secret)
    if (this.secrets.length === 0) {
      this.secrets.push(`rotated-${random()}`)
    }
  }

  /** The secret an access token is pinned to. */
  pinnedTo(accessToken: string): string | undefined {
    return this.pins.get(accessToken)
  }

  /** Whether the Admin API would accept this access token's credentials (expiry aside): its secret isn't revoked. */
  accessTokenWorks(accessToken: string): boolean {
    const secret = this.pins.get(accessToken)
    return secret !== undefined && this.secrets.includes(secret)
  }

  /** The merchant uninstalls the app: every token of the shop stops working. */
  uninstall(shop: string): void {
    this.retireAll(shop)
    this.uninstalled.add(shop)
    this.lastAppToken.delete(shop)
  }

  /** Assertions signed with this key are rejected from now on, and the tokens it minted end. */
  revokeKey(kid: string): void {
    this.revokedKeys.add(kid)
    this.lastAppToken.clear()
  }

  /** Calls for the shop that Shopify hasn't answered yet (held, delayed or being processed). */
  inFlight(shop: string): number {
    return this.open.get(shop) ?? 0
  }

  /** Application-only tokens issued for the shop, oldest first. */
  appTokensFor(shop: string): Array<string> {
    return [...(this.appTokens.get(shop) ?? [])]
  }

  /** A legacy non-expiring offline token, as the old OAuth flow issued. */
  legacyToken(shop: string): string {
    const token = `shpat_legacy_${++this.counter}_${random()}`
    this.legacyTokens.set(token, { shop })
    return token
  }

  /** Queue responses for the shop's next calls, in order. */
  script(shop: string, ...responses: Array<Scripted>): void {
    this.scripts.set(shop, [...(this.scripts.get(shop) ?? []), ...responses])
  }

  hold(shop: string): Hold {
    const hold = new Hold()
    this.holds.set(shop, [...(this.holds.get(shop) ?? []), hold])
    return hold
  }

  callsFor(shop: string, grant?: Grant): Array<Call> {
    return this.calls.filter((call) => call.shop === shop && (grant === undefined || call.grant === grant))
  }

  /** Every pair issued for the shop (exchanges, refreshes, migrations), oldest first. */
  pairsFor(shop: string): Array<Pair> {
    return [...(this.minted.get(shop) ?? [])]
  }

  /** The most recently issued pair for the shop. */
  lastPair(shop: string): Pair {
    const pair = this.minted.get(shop)?.at(-1)
    if (!pair) {
      throw new Error(`no pair issued for ${shop}`)
    }
    return pair
  }

  /** Whether Shopify would accept this refresh token now. */
  isLive(refreshToken: string): boolean {
    const state = this.refreshTokens.get(refreshToken)
    return state !== undefined && !state.retired
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const shop = url.hostname
    if (url.protocol !== 'https:' || url.pathname !== TOKEN_PATH || request.method !== 'POST') {
      return json(404, { errors: 'Not Found' })
    }
    this.open.set(shop, this.inFlight(shop) + 1)
    try {
      if (request.headers.get('content-type') === 'application/x-www-form-urlencoded') {
        return await this.clientCredentials(shop, new URLSearchParams(await request.text()))
      }
      return await this.secretGrant(shop, await request.text())
    } finally {
      this.open.set(shop, this.inFlight(shop) - 1)
    }
  }

  private async secretGrant(shop: string, text: string): Promise<Response> {
    const body = decodeTokenRequest(text)
    let grant: Grant
    let presented: unknown
    if (body.grant_type === 'refresh_token') {
      grant = 'refresh'
      presented = body.refresh_token
    } else if (
      body.grant_type === TOKEN_EXCHANGE &&
      body.subject_token_type === OFFLINE_ACCESS_TOKEN &&
      body.requested_token_type === OFFLINE_ACCESS_TOKEN &&
      body.expiring === '1'
    ) {
      grant = 'migrate'
      presented = body.subject_token
    } else {
      return json(400, { error: 'unsupported_grant_type' })
    }
    if (typeof presented !== 'string') {
      return json(400, { error: 'invalid_request' })
    }

    const secret = typeof body.client_secret === 'string' ? body.client_secret : undefined
    const call: Call = { shop, grant, presented, status: 0 }
    this.calls.push(call)
    let response: Response
    if (body.client_id !== API_KEY) {
      response = json(400, { error: 'application_cannot_be_found' })
    } else if (secret === undefined || !this.secrets.includes(secret)) {
      response = json(400, { error: 'invalid_request', error_description: 'Invalid client credentials' })
    } else {
      const scripted = this.scripts.get(shop)?.shift()
      if (scripted && !scripted.processed) {
        response = toResponse(scripted)
      } else {
        const processed =
          grant === 'refresh' ? this.refresh(shop, presented, secret) : this.migrate(shop, presented, secret)
        response = scripted ? toResponse(scripted) : processed
      }
    }
    call.status = response.status
    return this.respond(shop, response)
  }

  private async clientCredentials(shop: string, form: URLSearchParams): Promise<Response> {
    const call: Call = { shop, grant: 'mint', presented: form.get('client_assertion') ?? '', status: 0 }
    this.calls.push(call)
    const scripted = this.scripts.get(shop)?.shift()
    const response = scripted ? toResponse(scripted) : await this.mintAppToken(shop, form)
    call.status = response.status
    return this.respond(shop, response)
  }

  private async mintAppToken(shop: string, form: URLSearchParams): Promise<Response> {
    const keys = form
      .toString()
      .split('&')
      .map((pair) => pair.split('=')[0])
      .sort((a, b) => (a ?? '').localeCompare(b ?? ''))
      .join(',')
    if (
      keys !== 'client_assertion,client_assertion_type,client_id,grant_type' ||
      form.get('grant_type') !== 'client_credentials' ||
      form.get('client_assertion_type') !== JWT_BEARER ||
      form.get('client_id') !== API_KEY
    ) {
      return json(400, { error: 'invalid_request' })
    }
    if (!(await this.validAssertion(shop, form.get('client_assertion') ?? ''))) {
      return json(401, { error: 'invalid_client' })
    }
    if (this.uninstalled.has(shop) || !this.minted.has(shop)) {
      return json(401, { error: 'invalid_client' })
    }
    // One signing key is registered, so tokens are per shop: within the minute, the same one again.
    const now = clock.now()
    const last = this.lastAppToken.get(shop)
    if (last && now - last.mintedAt < APP_TOKEN_REUSE_MS) {
      return json(200, { access_token: last.token, scope: this.scope, expires_in: APP_TOKEN_LIFETIME_S })
    }
    const token = `shpat_app_${++this.counter}_${random()}`
    this.appTokens.set(shop, [...(this.appTokens.get(shop) ?? []), token])
    this.lastAppToken.set(shop, { token, mintedAt: now })
    return json(200, { access_token: token, scope: this.scope, expires_in: APP_TOKEN_LIFETIME_S })
  }

  private async validAssertion(shop: string, jwt: string): Promise<boolean> {
    const [header, claims, signature] = jwt.split('.')
    if (!header || !claims || !signature) {
      return false
    }
    const h = decodeHeader(decode(header))
    const c = decodeClaims(decode(claims))
    if (h.alg !== 'ES256' || h.kid !== APP_KEY_ID || this.revokedKeys.has(APP_KEY_ID)) {
      return false
    }
    const { d: _d, ...publicJwk } = APP_PRIVATE_JWK
    const key = await crypto.subtle.importKey('jwk', publicJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'verify',
    ])
    const verified = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      bytes(signature),
      new TextEncoder().encode(`${header}.${claims}`),
    )
    const { iat, exp, jti } = c
    const now = Math.floor(clock.now() / 1000)
    const valid =
      verified &&
      c.iss === API_KEY &&
      c.sub === API_KEY &&
      c.aud === `https://${shop}${TOKEN_PATH}` &&
      typeof iat === 'number' &&
      typeof exp === 'number' &&
      exp > now &&
      exp - iat <= 300 &&
      typeof jti === 'string' &&
      !this.jtis.has(jti)
    if (valid) {
      this.jtis.add(jti)
    }
    return valid
  }

  private async respond(shop: string, response: Response): Promise<Response> {
    const hold = this.holds.get(shop)?.shift()
    if (hold) {
      hold.reached = true
      await poll(() => hold.released, 30_000, 'the hold to be released')
    }
    if (this.delayMs > 0) {
      await new Promise((resolve) => {
        setTimeout(resolve, this.delayMs)
      })
    }
    return response
  }

  private refresh(shop: string, presented: string, secret: string): Response {
    const state = this.refreshTokens.get(presented)
    if (!state || state.shop !== shop || state.retired) {
      return json(401, { error: 'invalid_grant', error_description: 'This request requires an active refresh_token' })
    }
    // Presenting a refresh token retires the one it replaced.
    if (state.parent) {
      const parent = this.refreshTokens.get(state.parent)
      if (parent) {
        parent.retired = true
      }
    }
    // A replay returns the pair the first presentation got, pinned to the secret that one was sent with.
    state.next ??= this.mint(shop, secret, presented)
    return success(state.next)
  }

  private migrate(shop: string, presented: string, secret: string): Response {
    const state = this.legacyTokens.get(presented)
    if (!state || state.shop !== shop) {
      return json(400, { error: 'invalid_subject_token' })
    }
    if (!state.pair) {
      this.retireAll(shop)
      state.pair = this.mint(shop, secret)
    }
    return success(state.pair)
  }

  private mint(shop: string, secret: string, parent?: string): Pair {
    const n = ++this.counter
    const pair: Pair = {
      accessToken: `shpat_${n}_${random()}`,
      refreshToken: `shprt_${n}_${random()}`,
      scope: this.scope,
      expiresIn: ACCESS_TOKEN_LIFETIME_S,
      refreshTokenExpiresIn: REFRESH_TOKEN_LIFETIME_S,
    }
    this.refreshTokens.set(pair.refreshToken, { shop, retired: false, parent })
    this.pins.set(pair.accessToken, secret)
    this.minted.set(shop, [...(this.minted.get(shop) ?? []), pair])
    return pair
  }

  private retireAll(shop: string): void {
    for (const state of this.refreshTokens.values()) {
      if (state.shop === shop) {
        state.retired = true
      }
    }
  }
}

function success(pair: Pair): Response {
  return json(200, {
    access_token: pair.accessToken,
    scope: pair.scope,
    expires_in: pair.expiresIn,
    refresh_token: pair.refreshToken,
    refresh_token_expires_in: pair.refreshTokenExpiresIn,
  })
}

function decode(segment: string): string {
  return new TextDecoder().decode(bytes(segment))
}

function bytes(segment: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(segment.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0))
}

function toResponse(scripted: Scripted): Response {
  const body = scripted.text ?? (scripted.json === undefined ? '' : JSON.stringify(scripted.json))
  const headers = { 'content-type': scripted.text ? 'text/html' : 'application/json', ...scripted.headers }
  return new Response(body, { status: scripted.status, headers })
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': `req-${random()}` },
  })
}

async function poll(done: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`)
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 5)
    })
  }
}

function random(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

declare global {
  var __fakeShopify: FakeShopify | undefined
  var __testClockOffsetMs: number | undefined
  var __testDeployedApiSecret: string | undefined
}

export function fakeShopify(): FakeShopify {
  return (globalThis.__fakeShopify ??= new FakeShopify())
}

/** The objects' clock: real time plus an offset the tests move forward. */
export const clock = {
  now: (): number => Date.now() + (globalThis.__testClockOffsetMs ?? 0),
  advance(ms: number): void {
    globalThis.__testClockOffsetMs = (globalThis.__testClockOffsetMs ?? 0) + ms
  },
  reset(): void {
    globalThis.__testClockOffsetMs = 0
  },
}

/**
 * The client secret the objects are deployed with: the Worker's SHOPIFY_API_SECRET until a test deploys another. An
 * object reads it when it builds its core, so a deploy reaches only objects (re)started after it.
 */
export const deployment = {
  apiSecret: (env: { SHOPIFY_API_SECRET: string }): string =>
    globalThis.__testDeployedApiSecret ?? env.SHOPIFY_API_SECRET,
  deploy(secret: string): void {
    globalThis.__testDeployedApiSecret = secret
  },
  reset(): void {
    globalThis.__testDeployedApiSecret = undefined
  },
}
