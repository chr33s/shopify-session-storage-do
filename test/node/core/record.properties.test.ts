// oxlint-disable effecttsgo/schema-number -- NaN and infinities are inputs these rules must survive
// Properties of the pure decision rules (src/core/record.ts) over generated records, contexts and inputs.

import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'

import {
  alarmErrorDelay,
  clampMinValidity,
  decideGet,
  delay,
  failureRecord,
  mergeAlternates,
  nextAlarmAt,
  parseLegacySession,
  primaryRenewAfter,
  renewAfterAt,
  strip,
} from '../../../src/core/record.js'
import type { Alternate } from '../../../src/core/record.js'
import { ShopRecord } from '../../../src/schema.js'
import type { ShopRecord as ShopRecordType } from '../../../src/schema.js'

const SECOND = 1000
const MINUTE = 60 * SECOND
const DAY = 24 * 60 * MINUTE
const SHOP = 'prop.myshopify.com'

// Documented values (DESIGN §6, §6.3, §6.10).
const HARD_FLOOR = 6 * MINUTE
const SERVE_GRACE = 30 * SECOND
const SOFT_REFRESH = 15 * MINUTE
const MAX_MIN_VALIDITY = 40 * MINUTE
const MIN_ALARM_DELAY = MINUTE
const INTERACTIVE_BACKOFF_MAX = 2 * MINUTE
const MAX_RETRY_AFTER = 10 * MINUTE
const MAX_ALTERNATES = 5
const RENEW_JITTER_MIN_S = 180
const RENEW_JITTER_MAX_S = 480
const CREDS = ['cred-a', 'cred-b'] as const

/** A wall-clock instant between 2020 and 2100. */
const Epoch = Schema.Int.check(Schema.isBetween({ minimum: 1_577_836_800_000, maximum: 4_102_444_800_000 }))
const Cred = Schema.Literals(CREDS)
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))
const Kind = Schema.Literals(['transient', 'shop_unavailable', 'configuration'])
const Mode = Schema.Literals(['interactive', 'alarm'])

const Context = Schema.Struct({
  now: Epoch,
  minValidityMs: Schema.optionalKey(Schema.Finite),
  credFp: Cred,
  legacyCutoff: Epoch,
  unreadable: Schema.Boolean,
  hasToken: Schema.Boolean,
  inflight: Schema.Boolean,
  attempted: Schema.Boolean,
})

/** Any record the schema allows; `withCreds` aligns its credential fingerprints with a context's. */
const Record = ShopRecord

function withCreds(record: ShopRecordType, credFp: string): ShopRecordType {
  return strip({
    ...record,
    shop: SHOP,
    needsReauth: record.needsReauth && { ...record.needsReauth, credFp },
    failures: record.failures && { ...record.failures, credFp },
  })
}

const AlternateSchema = Schema.Struct({
  fp: Schema.Literals(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']),
  expires: Schema.optionalKey(Epoch),
})

const alternate = (a: typeof AlternateSchema.Type): Alternate =>
  strip({ refresh: { kid: 'k', iv: new Uint8Array(12), ct: new Uint8Array(16) }, fp: a.fp, expires: a.expires })

const Offset = Schema.Int.check(Schema.isBetween({ minimum: -120, maximum: 120 }))

/**
 * A record laid out around `now` (offsets in minutes), so every branch of decideGet is reached. `UndefinedOr`, as
 * fast-check rarely generates an optional key in a struct this wide.
 */
const Case = Schema.Struct({
  now: Epoch,
  shape: Schema.Literals(['chain', 'legacy', 'no_refresh', 'app_token']),
  expiresIn: Offset,
  token: Schema.Boolean,
  tokenInvalid: Schema.Boolean,
  quarantined: Schema.Boolean,
  failingFor: Schema.UndefinedOr(Offset),
  attemptSince: Schema.UndefinedOr(Offset),
  sameCred: Schema.Boolean,
})

const sealed = { kid: 'k', iv: new Uint8Array(12), ct: new Uint8Array(16) }

// The rules decideGet answers by, as DESIGN §6.2 states them.
/** A legacy token: no `expires`, no `refresh`. */
const legacyToken = (record: ShopRecordType): boolean => record.expires === undefined && record.refresh === undefined
/** Usable legacy token, besides validity and the cutoff: no call Shopify may have processed (step 4). */
const noAttemptOutstanding = (record: ShopRecordType): boolean =>
  record.attemptSince === undefined && record.failures?.ambiguousSince === undefined
/** Cooldown: `failures.retryAt > now` and the credFp matches. */
const cooldown = (record: ShopRecordType, now: number, credFp: string): boolean =>
  record.failures !== undefined && record.failures.retryAt > now && record.failures.credFp === credFp

function recordFor(c: typeof Case.Type, credFp: string): ShopRecordType {
  const at = (minutes: number) => c.now + minutes * MINUTE
  const cred = c.sameCred ? credFp : 'cred-other'
  return strip({
    v: 1 as const,
    shop: SHOP,
    pairObtainedAt: at(-60),
    token: c.token ? sealed : undefined,
    tokenFp: c.token ? 'fp' : undefined,
    expires: c.shape === 'legacy' ? undefined : at(c.expiresIn),
    refresh: c.shape === 'chain' ? sealed : undefined,
    refreshFp: c.shape === 'chain' ? 'rfp' : undefined,
    source: c.shape === 'app_token' ? ('app_token' as const) : ('exchange' as const),
    tokenInvalid: c.tokenInvalid ? true : undefined,
    needsReauth: c.quarantined ? { since: at(-30), reason: 'refresh_rejected' as const, credFp: cred } : undefined,
    failures:
      c.failingFor === undefined
        ? undefined
        : {
            count: 1,
            kind: 'transient' as const,
            code: 'http_503',
            since: at(-5),
            retryAt: at(c.failingFor),
            credFp: cred,
          },
    attemptSince: c.attemptSince === undefined ? undefined : at(c.attemptSince),
  })
}

describe('decideGet', () => {
  it.prop(
    'never serves what must not be served, and only calls when it may',
    { record: Record, context: Context, sameCred: Schema.Boolean },
    ({ record: generated, context, sameCred }) => {
      const record = withCreds(generated, sameCred ? context.credFp : 'cred-other')
      const c = { ...context, minValidity: clampMinValidity(context.minValidityMs) }
      const decision = decideGet(record, c)
      switch (decision.kind) {
        case 'serve':
          assert.isFalse(c.unreadable)
          assert.isTrue(c.hasToken)
          assert.notOk(record.tokenInvalid)
          assert.isUndefined(record.needsReauth)
          assert.notStrictEqual(record.source, 'app_token')
          if (legacyToken(record)) {
            assert.isBelow(c.now, c.legacyCutoff)
            assert.isTrue(noAttemptOutstanding(record))
          } else {
            assert.isBelow(c.now, record.expires ?? -Infinity)
          }
          break
        case 'call':
          assert.isFalse(c.attempted)
          assert.isFalse(c.unreadable)
          assert.isTrue(c.inflight || !cooldown(record, c.now, c.credFp))
          if (decision.intent === 'refresh') {
            assert.isDefined(record.refresh)
          } else {
            assert.isTrue(legacyToken(record))
          }
          break
        case 'tokenless':
          if (decision.retryAfterMs !== undefined) {
            assert.isAtLeast(decision.retryAfterMs, 0)
          }
          break
        case 'needs_reauth':
          assert.isAtMost(decision.since, Math.max(c.now, record.needsReauth?.since ?? c.now))
          break
      }
      return true
    },
  )
})

describe('decideGet around now', () => {
  it.prop(
    'serves only a usable token, inside its validity, and calls only when allowed',
    {
      case: Case,
      minValidityMs: Schema.optionalKey(Schema.Finite),
      credFp: Cred,
      hasToken: Schema.Boolean,
      inflight: Schema.Boolean,
      attempted: Schema.Boolean,
      legacyCutoffIn: Offset,
    },
    ({ case: shape, minValidityMs, credFp, hasToken, inflight, attempted, legacyCutoffIn }) => {
      const record = recordFor(shape, credFp)
      const c = {
        now: shape.now,
        minValidity: clampMinValidity(minValidityMs),
        credFp,
        legacyCutoff: shape.now + legacyCutoffIn * MINUTE,
        unreadable: false,
        hasToken: hasToken && shape.token,
        inflight,
        attempted,
      }
      const decision = decideGet(record, c)
      if (decision.kind === 'serve') {
        assert.isTrue(c.hasToken)
        assert.notOk(record.tokenInvalid)
        assert.isUndefined(record.needsReauth)
        assert.notStrictEqual(record.source, 'app_token')
        if (legacyToken(record)) {
          assert.isBelow(c.now, c.legacyCutoff)
          assert.isTrue(noAttemptOutstanding(record))
        } else {
          // Served below the requested validity only as a last resort, and never within its last 30 s.
          assert.isBelow(c.now, (record.expires ?? -Infinity) - 30 * SECOND)
        }
      }
      if (decision.kind === 'call') {
        assert.isFalse(c.attempted)
        assert.isTrue(c.inflight || !cooldown(record, c.now, c.credFp))
      }
      return true
    },
  )
})

/**
 * An instant near a threshold: on it, or some minutes away, then nudged by ±1 ms or ±1 min, so an off-by-one or a
 * comparison that ends a minute early is hit in most runs rather than by luck.
 */
const Near = Schema.Struct({
  exact: Schema.Boolean,
  minutes: Offset,
  nudge: Schema.Literals([-MINUTE, -1, 0, 1, MINUTE]),
})
const near = (threshold: number, n: typeof Near.Type): number =>
  threshold + (n.exact ? 0 : n.minutes * MINUTE) + n.nudge

/**
 * Every instant decideGet compares, laid out around the threshold it is compared with. Absent fields are
 * `UndefinedOr`, not `optionalKey`: fast-check all but stops generating optional keys in a struct this wide.
 */
const Boundary = Schema.Struct({
  now: Epoch,
  shape: Schema.Literals(['chain', 'legacy', 'no_refresh']),
  minValidityMinutes: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50 }))),
  /** `expires - now` is compared with minValidity, the serve grace and SOFT_REFRESH. */
  expiresFrom: Schema.Literals(['minValidity', 'grace', 'soft', 'now']),
  expires: Near,
  retryAt: Schema.UndefinedOr(Near),
  attemptSince: Schema.UndefinedOr(Near),
  cutoff: Near,
  quarantined: Schema.UndefinedOr(Schema.Boolean),
  sameCred: Schema.Boolean,
  quarantineSameCred: Schema.Boolean,
  hasToken: Schema.Boolean,
  tokenInvalid: Schema.Boolean,
  inflight: Schema.Boolean,
  attempted: Schema.Boolean,
})

type GetDecision = ReturnType<typeof decideGet>

/** DESIGN §6.2 steps 3–7 for a readable record, restated. */
function expectedGet(record: ShopRecordType, c: Parameters<typeof decideGet>[1]): GetDecision {
  const cooldown =
    record.failures !== undefined && record.failures.retryAt > c.now && record.failures.credFp === c.credFp
  const canCall = !c.attempted && (c.inflight || !cooldown)
  const legacy = legacyToken(record)
  if (record.needsReauth) {
    // A quarantined chain or legacy token is retried once under new credentials; there is nothing else to retry.
    const intent = legacy ? 'migrate' : record.refresh ? 'refresh' : undefined
    if (intent && record.needsReauth.credFp !== c.credFp && canCall) {
      return { kind: 'call', intent, quarantined: true }
    }
    return { kind: 'needs_reauth', since: record.needsReauth.since, reason: record.needsReauth.reason }
  }
  const usable = c.hasToken && !record.tokenInvalid
  if (legacy) {
    if (c.inflight && !c.attempted) {
      return { kind: 'call', intent: 'migrate', quarantined: false }
    }
    return usable && noAttemptOutstanding(record) && c.now < c.legacyCutoff
      ? { kind: 'serve', background: false }
      : { kind: 'tokenless', reason: 'legacy_unusable' }
  }
  const expires = record.expires ?? -Infinity
  const remaining = expires - c.now
  if (!record.refresh) {
    return usable && remaining > c.minValidity
      ? { kind: 'serve', background: false }
      : { kind: 'needs_reauth', since: Math.min(c.now, expires), reason: 'no_refresh_token' }
  }
  if (!usable || remaining < c.minValidity) {
    if (canCall) {
      return { kind: 'call', intent: 'refresh', quarantined: false }
    }
    if (usable && c.now < expires - SERVE_GRACE) {
      return { kind: 'serve', background: false }
    }
    const retryAfterMs = cooldown ? (record.failures?.retryAt ?? c.now) - c.now : c.inflight ? SECOND : undefined
    return strip({ kind: 'tokenless' as const, reason: 'token_endpoint' as const, retryAfterMs })
  }
  return { kind: 'serve', background: remaining < SOFT_REFRESH && !c.inflight && !cooldown }
}

describe('decideGet at its time boundaries', () => {
  it.prop(
    'answers exactly as DESIGN §6.2 says, on, just before and just after every threshold',
    { b: Boundary, credFp: Cred },
    ({ b, credFp }) => {
      const minValidity = clampMinValidity(
        b.minValidityMinutes === undefined ? undefined : b.minValidityMinutes * MINUTE,
      )
      const threshold = { minValidity, grace: SERVE_GRACE, soft: SOFT_REFRESH, now: 0 }[b.expiresFrom]
      const at = (n: typeof Near.Type) => near(b.now, n)
      const record: ShopRecordType = strip({
        v: 1 as const,
        shop: SHOP,
        pairObtainedAt: b.now - 60 * MINUTE,
        token: sealed,
        tokenFp: 'fp',
        expires: b.shape === 'legacy' ? undefined : near(b.now + threshold, b.expires),
        refresh: b.shape === 'chain' ? sealed : undefined,
        refreshFp: b.shape === 'chain' ? 'rfp' : undefined,
        source: 'exchange' as const,
        tokenInvalid: b.tokenInvalid ? true : undefined,
        needsReauth: b.quarantined
          ? {
              since: b.now - 30 * MINUTE,
              reason: 'refresh_rejected' as const,
              credFp: b.quarantineSameCred ? credFp : 'cred-other',
            }
          : undefined,
        failures:
          b.retryAt === undefined
            ? undefined
            : {
                count: 1,
                kind: 'transient' as const,
                code: 'http_503',
                since: b.now - 5 * MINUTE,
                retryAt: at(b.retryAt),
                credFp: b.sameCred ? credFp : 'cred-other',
              },
        attemptSince: b.attemptSince === undefined ? undefined : at(b.attemptSince),
      })
      const c = {
        now: b.now,
        minValidity,
        credFp,
        legacyCutoff: at(b.cutoff),
        unreadable: false,
        hasToken: b.hasToken,
        inflight: b.inflight,
        attempted: b.attempted,
      }
      assert.deepStrictEqual(decideGet(record, c), expectedGet(record, c))
    },
    { arbitrary: { runs: 20_000 } },
  )
})

describe('schedules and backoff', () => {
  it.prop(
    'the next alarm is never sooner than a minute from now',
    { record: Record, now: Epoch, credFp: Cred, migrateLegacy: Schema.Boolean, unreadable: Schema.Boolean },
    ({ record, now, credFp, migrateLegacy, unreadable }) => {
      const at = nextAlarmAt(withCreds(record, credFp), { now, credFp, migrateLegacy, unreadable })
      return at === null || at >= now + MIN_ALARM_DELAY
    },
  )

  it.prop(
    'a backoff is positive and bounded, and never shorter for more failures',
    { count: Count, kind: Kind, mode: Mode, retryAfterMs: Schema.optionalKey(Schema.Finite) },
    ({ count, kind, mode, retryAfterMs }) => {
      const options = retryAfterMs === undefined ? {} : { retryAfterMs }
      const wait = delay(count, kind, mode, options)
      // Positive, except that a request-driven call honours `Retry-After: 0` as given (DESIGN §6).
      if (retryAfterMs === undefined || mode === 'alarm' || kind !== 'transient') {
        assert.isAbove(wait, 0)
      } else {
        assert.isAtLeast(wait, 0)
      }
      assert.isAtMost(wait, DAY)
      if (kind === 'transient' && mode === 'interactive') {
        assert.isAtMost(wait, Math.max(INTERACTIVE_BACKOFF_MAX, MAX_RETRY_AFTER))
      }
      return retryAfterMs !== undefined || delay(count + 1, kind, mode) >= delay(count, kind, mode)
    },
  )

  it.prop('the alarm error backoff grows with failed runs', [Count], ([count]) => {
    const wait = alarmErrorDelay(count)
    return wait >= MIN_ALARM_DELAY && alarmErrorDelay(count + 1) >= wait
  })

  it.prop(
    'a renewal falls inside the jitter window, whatever the random input',
    [Epoch, Schema.Number],
    ([expires, random]) => {
      const at = renewAfterAt(expires, random)
      return at >= expires - RENEW_JITTER_MAX_S * SECOND && at <= expires - RENEW_JITTER_MIN_S * SECOND
    },
  )

  it.prop(
    'a primary renewal is never before half the token life',
    [Epoch, Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7_200_000 })), Schema.Number],
    ([obtainedAt, lifetime, random]) => {
      const expires = obtainedAt + lifetime
      return primaryRenewAfter(obtainedAt, expires, random) >= obtainedAt + lifetime / 2
    },
  )

  it.prop('minValidity is always clamped to the floor and the cap', [Schema.Number], ([ms]) => {
    const clamped = clampMinValidity(ms)
    return clamped >= HARD_FLOOR && clamped <= MAX_MIN_VALIDITY
  })
})

describe('failures', () => {
  it.prop(
    'counts an episode under the same credentials, and reports each new kind and code once',
    {
      record: Record,
      kind: Kind,
      code: Schema.Literals(['http_503', 'timeout', 'invalid_client']),
      now: Epoch,
      mode: Mode,
      credFp: Cred,
      sameCred: Schema.Boolean,
    },
    ({ record: generated, kind, code, now, mode, credFp, sameCred }) => {
      const prev = withCreds(generated, sameCred ? credFp : 'cred-other')
      const { record, report } = failureRecord(prev, { kind, code }, now, mode, credFp)
      const failures = record.failures
      assert.isDefined(failures)
      // DESIGN §6.4: the failure is filed with its kind and code under the current credentials, retried later, and
      // reported when its kind:code changes (stored in `reported`). An ambiguous episode's start is kept.
      assert.include(failures, { kind, code, credFp, reported: `${kind}:${code}` })
      assert.isAbove(failures?.retryAt ?? -Infinity, now)
      if (prev.failures?.credFp !== credFp) {
        // A new episode (none yet, or credentials fixed since) counts this failure.
        assert.isAtLeast(failures?.count ?? 0, 1)
      } else if (Number.isSafeInteger(prev.failures.count + 1)) {
        // The episode goes on (a count past 2^53 can't grow; the schema allows one).
        assert.isAbove(failures?.count ?? 0, prev.failures.count)
      }
      assert.strictEqual(failures?.ambiguousSince, prev.failures?.ambiguousSince)
      assert.strictEqual(report, prev.failures?.reported !== `${kind}:${code}`)
      return true
    },
  )
})

describe('alternates', () => {
  it.prop(
    'keeps at most five, unique, never the current token, out of what it was given',
    {
      head: Schema.Array(AlternateSchema),
      tail: Schema.optionalKey(Schema.Array(AlternateSchema)),
      currentFp: Schema.optionalKey(Schema.Literals(['a', 'b', 'z'])),
    },
    ({ head, tail, currentFp }) => {
      const given = [...head, ...(tail ?? [])].map(alternate)
      const { alternates = [], dropped } = mergeAlternates(head.map(alternate), tail?.map(alternate), currentFp)
      const fps = alternates.map((a) => a.fp)
      const unique = new Set(given.flatMap((a) => (a.fp === currentFp ? [] : [a.fp])))
      assert.isAtMost(alternates.length, MAX_ALTERNATES)
      assert.strictEqual(new Set(fps).size, fps.length)
      assert.notInclude(fps, currentFp)
      assert.isTrue(fps.every((fp) => unique.has(fp)))
      assert.strictEqual(alternates.length + dropped, unique.size)
      if (unique.size <= MAX_ALTERNATES) {
        // Nothing dropped: first-seen order, newest first.
        assert.deepStrictEqual(fps, [...unique])
      }
      return true
    },
  )
})

describe('legacy sessions', () => {
  it.prop('parse never throws on any JSON', [Schema.Json], ([raw]) => {
    const parsed = parseLegacySession(raw, SHOP)
    return parsed.kind === 'absent' || parsed.kind === 'invalid' || parsed.kind === 'session'
  })

  it.prop(
    'parse never throws on property arrays with arbitrary values',
    [
      Schema.Array(
        Schema.Tuple([
          Schema.Literals(['id', 'shop', 'isOnline', 'scope', 'accessToken', 'expires', 'refreshToken', 'x']),
          Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
        ]),
      ),
    ],
    ([entries]) => {
      const parsed = parseLegacySession(entries, SHOP)
      return parsed.kind !== 'absent'
    },
  )
})

describe('strip', () => {
  it.prop(
    'drops exactly the undefined fields',
    [Schema.Record(Schema.String, Schema.UndefinedOr(Schema.Number))],
    ([value]) => {
      const out = strip({ ...value })
      return Object.entries(value).every(([key, field]) =>
        field === undefined ? !Object.hasOwn(out, key) : Object.is(out[key], field),
      )
    },
  )
})
