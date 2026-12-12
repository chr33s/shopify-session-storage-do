// oxlint-disable effecttsgo/schema-number -- non-finite numbers in a response body are part of what is generated
// Properties of the token endpoint's classification (src/token-client.ts) over generated responses: whatever
// Shopify (or anything in between) answers, a call resolves to a well-formed result that leaks nothing.

import { assert, describe, it } from '@effect/vitest'
import { Effect, Match, Schema } from 'effect'

import { createAppTokenClient, createTokenClient } from '../../src/token-client.js'
import type { TokenCallResult } from '../../src/types.js'

const SHOP = 'prop.myshopify.com'
/** Planted in every body: it must never reach a failure's fields (they end up in logs and reports). */
const MARKER = 'SECRET-MARKER'
const NO_BODY = new Set([204, 205, 304])
const OUTCOMES = new Set(['success', 'terminal', 'transient', 'shop_unavailable', 'configuration'])

const Status = Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 }))

/** A token response body: well-formed, partial, or not JSON at all. */
const Body = Schema.Union([
  Schema.String,
  Schema.Struct({
    access_token: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Null])),
    refresh_token: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
    expires_in: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
    refresh_token_expires_in: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
    scope: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
    error: Schema.optionalKey(Schema.String),
    error_description: Schema.optionalKey(Schema.String),
  }),
])

const Answer = Schema.Struct({
  status: Status,
  body: Body,
  html: Schema.Boolean,
  retryAfter: Schema.optionalKey(Schema.Union([Schema.String, Schema.Int])),
  requestId: Schema.optionalKey(Schema.String),
  challenge: Schema.Boolean,
})

type Answer = typeof Answer.Type

/** Header values can't hold control or non-ASCII characters; anything else goes. */
function headerValue(value: string): string {
  return value.replaceAll(/[^\u0020-\u007E]/g, '')
}

function responseFor(answer: Answer): Response {
  const text =
    typeof answer.body === 'string'
      ? `${answer.body} ${MARKER}`
      : JSON.stringify({ ...answer.body, error_description: `${answer.body.error_description ?? ''} ${MARKER}` })
  const headers = new Headers({ 'content-type': answer.html ? 'text/html' : 'application/json' })
  if (answer.retryAfter !== undefined) {
    headers.set('retry-after', headerValue(String(answer.retryAfter)))
  }
  if (answer.requestId !== undefined) {
    // Header values can't hold control characters; anything else goes.
    headers.set('x-request-id', headerValue(answer.requestId))
  }
  if (answer.challenge) {
    headers.set('cf-mitigated', 'challenge')
  }
  return new Response(NO_BODY.has(answer.status) ? null : text, { status: answer.status, headers })
}

/** Checks every result whatever it is; returns the result for further checks. */
function wellFormed(result: TokenCallResult): TokenCallResult {
  assert.isTrue(OUTCOMES.has(result.outcome))
  assert.isTrue(Number.isFinite(result.sentAt))
  if (result.requestId !== undefined) {
    assert.match(result.requestId, /^[\w.:-]{1,128}$/)
  }
  if (result.outcome !== 'success') {
    // Machine codes only: never text from the body.
    assert.match(result.code, /^[a-z0-9_]{1,64}$/)
    assert.notInclude(JSON.stringify(result), MARKER)
    if (result.retryAfterMs !== undefined) {
      assert.isAtLeast(result.retryAfterMs, 0)
      assert.isAtMost(result.retryAfterMs, 10 * 60_000)
    }
  }
  return result
}

let next: Answer | undefined
const fetch: typeof globalThis.fetch = async () => {
  if (!next) {
    throw new Error('no answer scripted')
  }
  return responseFor(next)
}
const now = () => Date.UTC(2026, 9, 1)
const tokens = createTokenClient({ apiKey: 'key', apiSecretKey: 'secret', fetch, now })
const appTokens = createAppTokenClient({
  apiKey: 'key',
  fetch,
  now,
  signer: { kid: 'kid', sign: async () => 'header.claims.signature' },
})

const call = (grant: 'refresh' | 'migrate' | 'mint', answer: Answer) =>
  Effect.promise(() => {
    next = answer
    return Match.value(grant).pipe(
      Match.when('mint', () => appTokens.mint(SHOP)),
      Match.when('refresh', () => tokens.refresh(SHOP, 'shprt_token')),
      Match.when('migrate', () => tokens.migrate(SHOP, 'shpat_legacy')),
      Match.exhaustive,
    )
  })

const Grant = Schema.Literals(['refresh', 'migrate', 'mint'])

describe('token endpoint classification', () => {
  it.effect.prop('always resolves to a well-formed result that leaks nothing', [Grant, Answer], ([grant, answer]) =>
    Effect.map(call(grant, answer), (result) => {
      wellFormed(result)
      return true
    }),
  )

  it.effect.prop('reads the status the way DESIGN §2 lays out', [Grant, Answer], ([grant, answer]) =>
    Effect.map(call(grant, answer), (result) => {
      const { status } = answer
      if (result.outcome === 'success') {
        // Only a 2xx with an access token.
        assert.isTrue(status >= 200 && status < 300)
        assert.isTrue(result.accessToken.length > 0)
        return true
      }
      if (status >= 200 && status < 300) {
        // A 2xx without a usable token may have been processed, whatever else it carries.
        assert.deepInclude(result, { outcome: 'transient', code: 'invalid_response', ambiguous: true })
      } else if (status >= 300 && status < 400) {
        // Never followed: the body carries a secret. A redirect says the configuration is wrong.
        assert.deepInclude(result, { outcome: 'configuration', code: 'redirect' })
      } else if (answer.challenge) {
        // A Cloudflare challenge never reached Shopify: transient, not ambiguous, no verdict on the credentials.
        assert.deepInclude(result, { outcome: 'transient', code: 'challenge', ambiguous: false })
      } else if (status >= 500) {
        assert.deepInclude(result, { outcome: 'transient', ambiguous: true })
      } else if (result.outcome === 'terminal' && grant !== 'mint') {
        // The chain is only declared dead on its documented codes.
        assert.include(
          ['invalid_grant', 'invalid_request', 'invalid_subject_token', 'invalid_requested_token_type'],
          result.code,
        )
      }
      return true
    }),
  )
})
