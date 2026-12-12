// Model-based tests of the core: random sequences of what happens to a shop (library exchanges, expiring or legacy,
// library and app loads, bursts of concurrent loads, alarms and legacy migrations, 401 reports, evictions,
// uninstalls, time passing, outages and lost responses) against a model of Shopify's token endpoints, checking the
// invariants DESIGN §5–§6 rest on after every step. With the app-token fallback on, app loads may be answered with
// an application-only token (§6.10). Primary mode (§6.11), whose records are a token cache with no chain, runs its
// own sequences against the modelled mint: loads, bursts, Admin 401s, key revocations and deploys, mint outages,
// uninstalls (some landing mid-mint), destroys and time crossing the renew window, the serve grace and expiry.

import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'

import { strip } from '../../../src/core/record.js'
import { ShopRecord } from '../../../src/schema.js'
import type { TokenCallResult } from '../../../src/types.js'
import { CUTOFF, HOUR, SHOP, makeHarness } from './fakes.js'

const MINUTE = 60_000
const ACCESS_LIFETIME_S = 3600
const REFRESH_LIFETIME_S = 90 * 86_400
/** How long Shopify answers a repeated migration with the pair it issued (DESIGN §2). */
const MIGRATION_REPLAY_MS = 7 * 24 * 60 * MINUTE

/** Shopify keeps serving an app token until this close to its expiry (DESIGN §6.11). */
const APP_CACHE_SERVE_GRACE = 5000
/** Mint attempts per flight: the first and up to three retries (DESIGN §6.11). */
const MINT_MAX_ATTEMPTS = 4
/** What `minValidityMs` is clamped to (DESIGN §6.2). */
const HARD_FLOOR = 6 * 60_000
const MAX_MIN_VALIDITY = 40 * 60_000
/** A rejection stored without `retryAt` holds this long (DESIGN §6.10). */
const MINT_REJECTED_RECHECK = 24 * 60 * 60_000

type Pair = { accessToken: string; refreshToken: string; issuedAt: number }
type Fault = 'down' | 'lost'
/** `throttled` answers 429 with a Retry-After, which primary mode never retries. */
type MintFault = Fault | 'throttled'
type AppToken = { kid: string; issuedAt: number; expiresAt: number; dead: boolean }

/**
 * Shopify's token endpoint for one shop, with its rotation rules: an exchange retires every other refresh token;
 * presenting a refresh token returns its successor (the same one when presented again) and retires the token it
 * replaced. A migration invalidates the legacy token at once and starts a chain; the identical request within 7 days
 * returns the same pair (its access token extended). Application-only mints succeed while the app is installed and
 * the signing key is not revoked; a second mint under the same key within the minute returns the same token (with
 * what is left of its life). Revoking a key ends its tokens, as does an uninstall or an Admin API 401.
 * Faults: `down` answers 503 without processing; `lost` processes the call and loses the answer.
 */
class ShopifyModel {
  private counter = 0
  private readonly refreshTokens = new Map<string, { retired: boolean; parent?: string; next?: Pair }>()
  /** Legacy tokens, and when and into what a migration turned them. */
  private readonly legacyTokens = new Map<string, { invalidatedAt?: number; pair?: Pair }>()
  /** Every access token issued (refreshes, migrations, mints) and when its lifetime started. */
  readonly accessTokens = new Map<string, number>()
  readonly faults: Array<Fault> = []
  /** Faults for application-only mints, applied like `faults`. */
  readonly mintFaults: Array<MintFault> = []
  /** Every application-only token minted, under which key, and when it dies. */
  readonly appTokens = new Map<string, AppToken>()
  readonly revokedKids = new Set<string>()
  /** Lifetime of each new application-only token (≤ 1 h). */
  appTokenLifetimeS = ACCESS_LIFETIME_S
  mints = 0
  /** Mints answered with anything but a token. */
  mintFailures = 0
  mintsRunning = 0
  maxMintsRunning = 0
  /** Runs once a mint has been processed, before its answer reaches the core (what lands while it is in flight). */
  onMinted: Effect.Effect<void> | undefined
  /** When the core may mint again after the last transient failure (its one-minute or Retry-After hold). */
  mintHoldUntil = 0
  installed = true
  running = 0
  maxRunning = 0
  calls = 0
  /** Every refresh or legacy token presented, in order. */
  readonly presented: Array<string> = []

  constructor(private readonly clock: { now: () => number }) {}

  exchange(): Pair {
    this.installed = true
    this.retireAll()
    return this.mint()
  }

  /** An exchange with expiring tokens off: a non-expiring token. */
  legacyExchange(): string {
    this.installed = true
    this.retireAll()
    const token = `shpua_${++this.counter}`
    this.legacyTokens.set(token, {})
    return token
  }

  uninstall(): void {
    this.installed = false
    this.retireAll()
    for (const token of this.appTokens.values()) {
      token.dead = true
    }
    for (const [token, state] of this.legacyTokens) {
      this.legacyTokens.set(token, { invalidatedAt: state.invalidatedAt ?? this.clock.now() })
    }
  }

  isLive(refreshToken: string | undefined): boolean {
    const state = refreshToken === undefined ? undefined : this.refreshTokens.get(refreshToken)
    return state !== undefined && !state.retired
  }

  anyLive(): boolean {
    return [...this.refreshTokens.values()].some((state) => !state.retired)
  }

  /** What the Admin API answers 401 to from now on: a revoked key's tokens. */
  revoke(kid: string): void {
    this.revokedKids.add(kid)
    for (const token of this.appTokens.values()) {
      if (token.kid === kid) {
        token.dead = true
      }
    }
  }

  /** An Admin API 401 for this token: it is dead whatever the reason. */
  kill(token: string): void {
    const state = this.appTokens.get(token)
    if (state) {
      state.dead = true
    }
  }

  /** The Admin API accepts it. */
  appTokenLive(token: string): boolean {
    const state = this.appTokens.get(token)
    return state !== undefined && !state.dead && this.clock.now() < state.expiresAt
  }

  /** Legacy tokens Shopify still accepts. */
  liveLegacy(): Set<string> {
    return new Set(
      [...this.legacyTokens].flatMap(([token, state]) => (state.invalidatedAt === undefined ? [token] : [])),
    )
  }

  readonly refresh = (_shop: string, presented: string): Effect.Effect<TokenCallResult> =>
    this.call(presented, (sentAt, fault) => {
      const state = this.refreshTokens.get(presented)
      if (!state || state.retired) {
        return { outcome: 'terminal', sentAt, ambiguous: false, status: 401, code: 'invalid_grant' }
      }
      if (state.parent) {
        const parent = this.refreshTokens.get(state.parent)
        if (parent) {
          parent.retired = true
        }
      }
      state.next ??= this.mint(presented)
      return fault === 'lost' ? lost(sentAt) : this.success(sentAt, state.next)
    })

  readonly migrate = (_shop: string, legacyToken: string): Effect.Effect<TokenCallResult> =>
    this.call(legacyToken, (sentAt, fault) => {
      const state = this.legacyTokens.get(legacyToken)
      const now = this.clock.now()
      let pair: Pair | undefined
      if (state && state.invalidatedAt === undefined) {
        this.retireAll()
        pair = this.mint()
        this.legacyTokens.set(legacyToken, { invalidatedAt: now, pair })
      } else if (state?.invalidatedAt !== undefined && now - state.invalidatedAt <= MIGRATION_REPLAY_MS) {
        // Undefined when an uninstall, not a migration, invalidated it.
        pair = state.pair
      }
      if (!pair) {
        return { outcome: 'terminal', sentAt, ambiguous: false, status: 400, code: 'invalid_subject_token' }
      }
      // A replayed migration's access token is extended.
      this.accessTokens.set(pair.accessToken, now)
      return fault === 'lost' ? lost(sentAt) : this.success(sentAt, pair)
    })

  /**
   * Application-only tokens (§6.10, §6.11): not part of the chain, so counted apart from its calls, with their own
   * faults. A call that reaches Shopify is processed even when its answer is lost.
   */
  readonly mintAppToken = (kid: string): Effect.Effect<TokenCallResult> =>
    Effect.gen({ self: this }, function* () {
      this.mints++
      this.mintsRunning++
      this.maxMintsRunning = Math.max(this.maxMintsRunning, this.mintsRunning)
      // Let concurrent callers in while the mint is "on the wire".
      yield* Effect.sleep('1 millis')
      this.mintsRunning--
      const sentAt = this.clock.now()
      const fault = this.mintFaults.shift()
      if (fault === 'down' || fault === 'throttled') {
        this.mintFailures++
        const retryAfterMs = fault === 'throttled' ? 90_000 : undefined
        this.mintHoldUntil = sentAt + Math.max(MINUTE, retryAfterMs ?? 0)
        return strip({
          outcome: 'transient' as const,
          sentAt,
          ambiguous: fault === 'down',
          status: fault === 'down' ? 503 : 429,
          code: fault === 'down' ? 'http_503' : 'http_429',
          retryAfterMs,
        })
      }
      if (!this.installed || this.revokedKids.has(kid)) {
        this.mintFailures++
        return { outcome: 'terminal', sentAt, ambiguous: false, status: 401, code: 'invalid_client' } as const
      }
      const accessToken = this.appTokenFor(kid, sentAt)
      const state = this.appTokens.get(accessToken)
      const landed = this.onMinted
      this.onMinted = undefined
      if (landed) {
        yield* landed
      }
      if (fault === 'lost') {
        this.mintFailures++
        this.mintHoldUntil = sentAt + MINUTE
        return lost(sentAt)
      }
      const expiresIn = Math.floor(((state?.expiresAt ?? sentAt) - sentAt) / 1000)
      return { outcome: 'success', sentAt, accessToken, expiresIn, missing: [] } as const
    })

  /** The key's token from the last minute if it still works, else a new one. */
  private appTokenFor(kid: string, now: number): string {
    const recent = [...this.appTokens.keys()].reverse().find((token) => {
      const state = this.appTokens.get(token)
      return state?.kid === kid && now - state.issuedAt < MINUTE && this.appTokenLive(token)
    })
    if (recent !== undefined) {
      return recent
    }
    const accessToken = `shpat_app_${++this.counter}`
    this.appTokens.set(accessToken, {
      kid,
      issuedAt: now,
      expiresAt: now + this.appTokenLifetimeS * 1000,
      dead: false,
    })
    this.accessTokens.set(accessToken, now)
    return accessToken
  }

  /** One call on the wire, with the next fault applied; `answer` runs unless the call never reached Shopify. */
  private call(
    presented: string,
    answer: (sentAt: number, fault: Fault | undefined) => TokenCallResult,
  ): Effect.Effect<TokenCallResult> {
    return Effect.gen({ self: this }, function* () {
      this.running++
      this.calls++
      this.presented.push(presented)
      this.maxRunning = Math.max(this.maxRunning, this.running)
      // Let concurrent callers in while the call is "on the wire".
      yield* Effect.sleep('1 millis')
      const sentAt = this.clock.now()
      const fault = this.faults.shift()
      try {
        if (fault === 'down') {
          return { outcome: 'transient', sentAt, ambiguous: true, status: 503, code: 'http_503' } as const
        }
        return answer(sentAt, fault)
      } finally {
        this.running--
      }
    })
  }

  private success(sentAt: number, pair: Pair): TokenCallResult {
    return {
      outcome: 'success',
      sentAt,
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      expiresIn: ACCESS_LIFETIME_S,
      refreshTokenExpiresIn: REFRESH_LIFETIME_S,
      scope: 'read_products',
      missing: [],
    }
  }

  private mint(parent?: string): Pair {
    const n = ++this.counter
    const pair = { accessToken: `shpat_${n}`, refreshToken: `shprt_${n}`, issuedAt: this.clock.now() }
    this.refreshTokens.set(pair.refreshToken, parent === undefined ? { retired: false } : { retired: false, parent })
    this.accessTokens.set(pair.accessToken, pair.issuedAt)
    return pair
  }

  private retireAll(): void {
    for (const state of this.refreshTokens.values()) {
      state.retired = true
    }
  }
}

const lost = (sentAt: number): TokenCallResult => ({ outcome: 'transient', sentAt, ambiguous: true, code: 'timeout' })

/** One event, weighted towards what exercises the chain: loads, bursts and small steps of time. */
const Roll = Schema.Struct({
  roll: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99 })),
  n: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
})

type Caller = 'library' | 'app'

type Step =
  | { op: 'exchange' | 'legacyExchange' | 'migrateSwitch' | 'alarm' | 'report401' | 'evict' | 'uninstall' }
  | { op: 'get'; caller: Caller; minValidityMinutes?: number }
  | { op: 'burst'; callers: number; caller: Caller }
  | { op: 'advance'; minutes: number }
  | { op: 'fault'; fault: Fault; calls: number }

function stepOf({ roll, n }: typeof Roll.Type): Step {
  const caller: Caller = n % 3 === 0 ? 'app' : 'library'
  if (roll < 20) {
    return n % 2 === 0 ? { op: 'get', caller } : { op: 'get', caller, minValidityMinutes: 6 + (n % 35) }
  }
  if (roll < 35) {
    return { op: 'burst', callers: 2 + (n % 7), caller }
  }
  if (roll < 55) {
    // Minutes: enough to cross the refresh windows of a one-hour token.
    return { op: 'advance', minutes: 1 + (n % 90) }
  }
  if (roll < 60) {
    // Days: the keepalive, cooldowns and the quarantine GC.
    return { op: 'advance', minutes: (1 + (n % 40)) * 24 * 60 }
  }
  if (roll < 70) {
    return { op: 'alarm' }
  }
  if (roll < 80) {
    return { op: 'fault', fault: n % 2 === 0 ? 'down' : 'lost', calls: 1 + (n % 3) }
  }
  if (roll < 87) {
    return { op: 'report401' }
  }
  if (roll < 92) {
    return { op: 'evict' }
  }
  if (roll < 94) {
    return { op: 'migrateSwitch' }
  }
  if (roll < 98) {
    return n % 2 === 0 ? { op: 'exchange' } : { op: 'legacyExchange' }
  }
  return { op: 'uninstall' }
}

const isRecord = Schema.is(ShopRecord)

describe('the core against a model of Shopify', () => {
  it.effect.prop(
    'keeps its invariants under any sequence of events',
    {
      rolls: Schema.Array(Roll).check(Schema.isMinLength(10), Schema.isMaxLength(40)),
      startLegacy: Schema.Boolean,
      migrateLegacy: Schema.Boolean,
      fallback: Schema.Boolean,
    },
    ({ rolls, startLegacy, migrateLegacy, fallback }) =>
      Effect.gen(function* () {
        // The model reads the harness's clock, which exists once the harness does.
        const time = { now: (): number => 0 }
        const shopify = new ShopifyModel(time)
        const h = yield* makeHarness({ callerWaitMs: 1000, endpoint: shopify, migrateLegacy, appTokens: fallback })
        time.now = h.clock.now
        const appTokens = h.appTokens
        if (appTokens) {
          appTokens.mint = () => shopify.mintAppToken(appTokens.kid)
        }
        let core = h.core
        const reported = new Set<string>()
        let lastServed: { token: string; fp: string } | undefined
        /** Legacy tokens Shopify accepted when the current step began (a migration may land during it). */
        let liveLegacy = new Set<string>()

        const install = Effect.gen(function* () {
          const pair = shopify.exchange()
          const now = h.clock.now()
          yield* core.putSession({
            shop: SHOP,
            session: {
              shop: SHOP,
              accessToken: pair.accessToken,
              refreshToken: pair.refreshToken,
              expires: now + ACCESS_LIFETIME_S * 1000,
              refreshTokenExpires: now + REFRESH_LIFETIME_S * 1000,
              scope: 'read_products',
            },
          })
        })

        const installLegacy = Effect.gen(function* () {
          const token = shopify.legacyExchange()
          yield* core.putSession({ shop: SHOP, session: { shop: SHOP, accessToken: token, scope: 'read_products' } })
        })

        const checkServed = (answer: { status: string; session?: { accessToken: string }; tokenFp?: string }) => {
          if (answer.status !== 'ok' || !answer.session || answer.tokenFp === undefined) {
            return
          }
          const token = answer.session.accessToken
          const issuedAt = shopify.accessTokens.get(token)
          if (issuedAt === undefined) {
            // A legacy token: only one Shopify still accepted, and only before the cutoff.
            assert.isTrue(liveLegacy.has(token), 'served a token Shopify never issued or already invalidated')
            assert.isBelow(h.clock.now(), CUTOFF, 'served a legacy token after the cutoff')
          } else {
            // Only a token Shopify issued, still inside its lifetime.
            assert.isBelow(h.clock.now(), issuedAt + ACCESS_LIFETIME_S * 1000, 'served an expired token')
          }
          // Never one reported unauthorized.
          assert.isFalse(reported.has(answer.tokenFp), 'served a token reported unauthorized')
          lastServed = { token, fp: answer.tokenFp }
        }

        const step = (s: Step) =>
          Effect.gen(function* () {
            switch (s.op) {
              case 'exchange':
                return yield* install
              case 'legacyExchange':
                return yield* installLegacy
              case 'migrateSwitch':
                h.flags.migrateLegacy = !h.flags.migrateLegacy
                return
              case 'get':
                return checkServed(
                  yield* core.getSession(
                    strip({
                      shop: SHOP,
                      caller: s.caller,
                      minValidityMs: s.minValidityMinutes === undefined ? undefined : s.minValidityMinutes * MINUTE,
                    }),
                  ),
                )
              case 'burst': {
                const before = shopify.presented.length
                const loads = Array.from({ length: s.callers }, () => core.getSession({ shop: SHOP, caller: s.caller }))
                const answers = yield* Effect.all([...loads, core.alarm.pipe(Effect.as({ status: 'alarm' }))], {
                  concurrency: 'unbounded',
                })
                answers.forEach(checkServed)
                // Every caller in a burst shares one token call (or none). That call may go on to present alternates
                // after Shopify rejects the primary, but never presents a refresh token twice.
                const sent = shopify.presented.slice(before)
                assert.strictEqual(
                  new Set(sent).size,
                  sent.length,
                  `a burst presented a token twice: ${sent.join(', ')}`,
                )
                return
              }
              case 'alarm':
                return yield* core.alarm
              case 'report401':
                if (lastServed !== undefined) {
                  // Shopify answered 401, so it won't hand the token out again on a mint within the minute.
                  shopify.kill(lastServed.token)
                  reported.add(lastServed.fp)
                  yield* core.reportUnauthorized({ shop: SHOP, tokenFp: lastServed.fp })
                }
                return
              case 'evict':
                core = yield* h.newCore()
                return
              case 'uninstall':
                shopify.uninstall()
                yield* core.destroy({ shop: SHOP })
                return
              case 'advance':
                h.clock.advance(s.minutes * MINUTE)
                return
              case 'fault':
                for (let i = 0; i < s.calls; i++) {
                  shopify.faults.push(s.fault)
                }
                return
            }
          })

        const invariants = Effect.gen(function* () {
          yield* h.drain
          const record = h.store.record
          // Nothing fails unexpectedly: every outcome is one the design names.
          assert.deepStrictEqual(
            h.reports.filter((r) => r.context.kind === 'error').map((r) => r.context),
            [],
            'an unexpected error was reported',
          )
          // Storage only ever holds well-formed records.
          assert.isTrue(record === undefined || isRecord(record), 'stored a record that fails its schema')
          // Token calls are one at a time, however many callers.
          assert.isAtMost(shopify.maxRunning, 1, 'more than one token call in flight')
          // After everything settles, the registry marker exists exactly when the record does.
          assert.strictEqual(h.marker() !== undefined, record !== undefined, 'registry marker out of step')
          if (record && !record.needsReauth && record.refresh) {
            const held = [
              h.keyring.peek(record.refresh)?.plaintext,
              ...(record.alternates ?? []).map((a) => h.keyring.peek(a.refresh)?.plaintext),
            ]
            // A chain Shopify still honours is never lost while the shop is installed.
            if (shopify.anyLive()) {
              assert.isTrue(
                held.some((token) => shopify.isLive(token)),
                'lost the live refresh token',
              )
            }
          }
          if (record?.needsReauth) {
            // Quarantine is only ever for a chain (or legacy token) Shopify has really retired.
            assert.isFalse(shopify.isLive(h.keyring.peek(record.refresh)?.plaintext), 'quarantined a live chain')
            assert.isFalse(
              shopify.liveLegacy().has(h.keyring.peek(record.token)?.plaintext ?? ''),
              'quarantined a live legacy token',
            )
          }
        })

        yield* startLegacy ? installLegacy : install
        yield* invariants
        for (const s of rolls.map(stepOf)) {
          liveLegacy = shopify.liveLegacy()
          yield* step(s)
          yield* invariants
        }
        return true
      }),
    { timeout: 120_000, arbitrary: { runs: 300 } },
  )
})

// ---------------------------------------------------------------------------
// App-token primary mode (DESIGN §6.11)

/** Which served token an Admin API 401 is for: the latest, or one served earlier (a request that ran long). */
type Reported = { back: number; via: 'invalidate' | 'report' | 'writeBack' }

type PrimaryStep =
  | {
      op:
        | 'adminCall'
        | 'invalidateCache'
        | 'revokeKey'
        | 'deployKey'
        | 'uninstall'
        | 'destroy'
        | 'exchange'
        | 'evict'
        | 'alarm'
    }
  | { op: 'get'; caller: Caller; minValidityMinutes?: number }
  | { op: 'burst'; callers: number }
  | ({ op: 'unauthorized' } & Reported)
  | { op: 'uninstallDuringMint'; via: 'load' | 'invalidate'; reinstall: boolean }
  | { op: 'advance'; ms: number }
  | {
      op: 'advanceTo'
      target: (typeof TARGETS)[number]
      deltaMs: number
      /** Every mint fails from then on (until the faults are used up), as in an outage. */
      outage?: MintFault
    }
  | { op: 'mintFault'; fault: MintFault; calls: number }

const MINT_FAULTS: ReadonlyArray<MintFault> = ['down', 'lost', 'throttled']
/** Instants a load is compared with: the renew window, the default validity floor, the serve grace, expiry, holds. */
const TARGETS = ['renewAfter', 'floor', 'grace', 'expires', 'retryAt', 'hold'] as const
const VIAS = ['invalidate', 'report', 'writeBack'] as const

function primaryStepOf({ roll, n }: typeof Roll.Type): PrimaryStep {
  const caller: Caller = n % 3 === 0 ? 'app' : 'library'
  if (roll < 16) {
    return n % 2 === 0 ? { op: 'get', caller } : { op: 'get', caller, minValidityMinutes: 6 + (n % 35) }
  }
  if (roll < 26) {
    return { op: 'burst', callers: 2 + (n % 7) }
  }
  if (roll < 33) {
    return { op: 'adminCall' }
  }
  if (roll < 41) {
    return { op: 'unauthorized', back: n % 4 === 0 ? 1 + (n % 3) : 0, via: VIAS[n % 3] ?? 'invalidate' }
  }
  if (roll < 44) {
    return { op: 'invalidateCache' }
  }
  if (roll < 53) {
    // Seconds to an hour and a half: within the minute Shopify replays a token, across the renew window and expiry.
    return { op: 'advance', ms: n % 2 === 0 ? (n % 120) * 1000 : (1 + (n % 90)) * MINUTE }
  }
  if (roll < 56) {
    // Days: a rejection's hold and the 90-day GC.
    return { op: 'advance', ms: (1 + (n % 40)) * 24 * 60 * MINUTE }
  }
  if (roll < 72) {
    // On a threshold or a millisecond either side, sometimes with the next mint failing, then a load.
    // Independent digits of n: which threshold, which side of it, and whether mints fail there.
    const target = TARGETS[n % TARGETS.length] ?? 'renewAfter'
    const deltaMs = (Math.floor(n / TARGETS.length) % 3) - 1
    const outage = [undefined, 'down', 'throttled'][Math.floor(n / (TARGETS.length * 3)) % 3]
    return outage === 'down' || outage === 'throttled'
      ? { op: 'advanceTo', target, deltaMs, outage }
      : { op: 'advanceTo', target, deltaMs }
  }
  if (roll < 79) {
    return { op: 'mintFault', fault: MINT_FAULTS[n % 3] ?? 'down', calls: 1 + (n % MINT_MAX_ATTEMPTS) }
  }
  if (roll < 81) {
    return { op: 'revokeKey' }
  }
  if (roll < 84) {
    return { op: 'deployKey' }
  }
  if (roll < 86) {
    return { op: 'uninstall' }
  }
  if (roll < 89) {
    return { op: 'uninstallDuringMint', via: n % 2 === 0 ? 'load' : 'invalidate', reinstall: n % 4 < 2 }
  }
  if (roll < 91) {
    return { op: 'destroy' }
  }
  if (roll < 94) {
    return { op: 'exchange' }
  }
  if (roll < 97) {
    return { op: 'evict' }
  }
  return { op: 'alarm' }
}

type Served = { status: string; session?: { accessToken: string; expires?: number }; tokenFp?: string }

describe('primary mode against a model of Shopify', () => {
  it.effect.prop(
    'keeps its invariants under any sequence of events',
    {
      rolls: Schema.Array(Roll).check(Schema.isMinLength(10), Schema.isMaxLength(40)),
      start: Schema.Literals(['install', 'chainRow', 'none']),
      lifetimeS: Schema.Literals([3600, 3599, 900, 120]),
      strictSigningKid: Schema.Boolean,
    },
    ({ rolls, start, lifetimeS, strictSigningKid }) =>
      Effect.gen(function* () {
        const time = { now: (): number => 0 }
        const shopify = new ShopifyModel(time)
        shopify.appTokenLifetimeS = lifetimeS
        const h = yield* makeHarness({
          callerWaitMs: 1000,
          endpoint: shopify,
          appTokens: true,
          appTokenMode: 'primary',
          strictSigningKid,
        })
        time.now = h.clock.now
        const appTokens = h.appTokens
        assert.isDefined(appTokens)
        if (!appTokens) {
          return false
        }
        let core = h.core
        let kids = 1
        let exchanges = 0
        /** Tokens the app has seen an Admin API 401 for, and told the core about. */
        const told = new Set<string>()
        /** Tokens an uninstall ended: the destroy that follows tells the core, so none is served again. */
        const uninstalled = new Set<string>()
        /** Revoked keys the app has seen a 401 for: nothing minted under them is served after. */
        const noticed = new Set<string>()
        /** Every token served, oldest first, and its fingerprint. */
        const served: Array<string> = []
        const fps = new Map<string, string>()

        const cached = (): string | undefined => h.keyring.peek(h.store.record?.token)?.plaintext

        /** A stored rejection under the deployed key still holds. */
        const rejectionHeld = (): boolean => {
          const rejected = h.store.record?.mintRejected
          return (
            rejected !== undefined &&
            rejected.kid === appTokens.kid &&
            h.clock.now() < (rejected.retryAt ?? rejected.since + MINT_REJECTED_RECHECK)
          )
        }

        /** Mints made while a rejection under the deployed key held (an exchange only shortens it): none allowed. */
        let mintsWhileRejected = 0
        appTokens.mint = () => {
          if (rejectionHeld()) {
            mintsWhileRejected++
          }
          return shopify.mintAppToken(appTokens.kid)
        }

        /**
         * While Shopify mints (none failed this step, no hold left from one that did, no rejection held), a load is
         * answered from a fresh cache: before `renewAfter`, covering the validity asked for (or, for a token whose
         * whole life is shorter, its first half).
         */
        const checkFresh = (answer: Served, failuresBefore: number, minValidityMs?: number) => {
          const record = h.store.record
          const now = h.clock.now()
          if (
            answer.status !== 'ok' ||
            shopify.mintFailures !== failuresBefore ||
            now < shopify.mintHoldUntil ||
            rejectionHeld() ||
            !record
          ) {
            return
          }
          assert.strictEqual(answer.session?.accessToken, cached(), 'served a token other than the cache')
          assert.isBelow(now, record.renewAfter ?? -Infinity, 'served a cache past its renewAfter')
          const expires = record.expires ?? -Infinity
          const minValidity = Math.min(MAX_MIN_VALIDITY, Math.max(HARD_FLOOR, minValidityMs ?? 0))
          const lifetime = expires - record.pairObtainedAt
          const required = lifetime > minValidity ? minValidity : lifetime / 2
          assert.isAbove(expires - now, required, 'served a cache that does not cover the validity asked for')
        }

        /** Only a token Shopify minted, inside its serve grace, never one the app reported or the shop uninstalled. */
        const checkServed = (answer: Served, racingUninstall = false) => {
          if ((answer.status !== 'ok' && answer.status !== 'refreshed') || !answer.session) {
            return
          }
          const token = answer.session.accessToken
          const minted = shopify.appTokens.get(token)
          assert.isDefined(minted, `served ${token}, which Shopify never minted`)
          if (!minted || answer.tokenFp === undefined) {
            return
          }
          const now = h.clock.now()
          assert.isBelow(now, minted.expiresAt - APP_CACHE_SERVE_GRACE, 'served a token past its serve grace')
          assert.isAtMost(answer.session.expires ?? -Infinity, minted.expiresAt, 'claimed a longer life than Shopify')
          assert.isFalse(told.has(token), 'served a token after a 401 for it')
          assert.isFalse(noticed.has(minted.kid), 'served a token of a revoked key after a 401 revealed it')
          if (!racingUninstall) {
            assert.isTrue(shopify.installed, 'served a token after the uninstall')
            assert.isFalse(uninstalled.has(token), 'served a token from before an uninstall')
          }
          if (served.at(-1) !== token) {
            served.push(token)
          }
          fps.set(token, answer.tokenFp)
        }

        /** An Admin API 401 for `token`, as Shopify gave it: the app tells the core. */
        const tell = (token: string) => {
          shopify.kill(token)
          told.add(token)
          const kid = shopify.appTokens.get(token)?.kid
          if (kid !== undefined && shopify.revokedKids.has(kid)) {
            noticed.add(kid)
          }
        }

        /** The README's recipe: on a 401, invalidateAndRefresh once with the token used, and replay. */
        const recover = Effect.fnUntraced(function* (token: string) {
          const hadRecord = h.store.record !== undefined
          const wasCached = cached() === token
          tell(token)
          const result = yield* core.invalidateAndRefresh({ shop: SHOP, failedAccessToken: token })
          checkServed(result)
          if (!hadRecord) {
            assert.deepStrictEqual(result, { status: 'failed', kind: 'terminal', code: 'not_installed' })
          } else if (!wasCached) {
            assert.deepStrictEqual(result, { status: 'ignored_stale' }, 'remint for a token no longer cached')
          }
          if (result.status === 'ignored_stale') {
            // Another request replaced it: load again and replay.
            checkServed(yield* core.getSession({ shop: SHOP, caller: 'app' }))
          }
        })

        const exchange = Effect.gen(function* () {
          // An install, a reinstall, or authenticate.admin exchanging because the load found no token.
          shopify.installed = true
          const now = h.clock.now()
          yield* core.putSession({
            shop: SHOP,
            session: {
              shop: SHOP,
              accessToken: `shpua_exchange_${++exchanges}`,
              expires: now + HOUR,
              scope: 'read_products',
            },
          })
        })

        const uninstall = Effect.gen(function* () {
          for (const [token, state] of shopify.appTokens) {
            if (!state.dead) {
              uninstalled.add(token)
            }
          }
          shopify.uninstall()
          yield* core.destroy({ shop: SHOP })
        })

        const step = (s: PrimaryStep) =>
          Effect.gen(function* () {
            switch (s.op) {
              case 'get': {
                const failures = shopify.mintFailures
                const minValidityMs = s.minValidityMinutes === undefined ? undefined : s.minValidityMinutes * MINUTE
                const answer = yield* core.getSession(strip({ shop: SHOP, caller: s.caller, minValidityMs }))
                checkServed(answer)
                return checkFresh(answer, failures, minValidityMs)
              }
              case 'burst': {
                const before = { mints: shopify.mints, tokens: shopify.appTokens.size, failures: shopify.mintFailures }
                const loads = Array.from({ length: s.callers }, (_, i) =>
                  core.getSession({ shop: SHOP, caller: i % 2 === 0 ? 'library' : 'app' }),
                )
                const answers = yield* Effect.all([...loads, core.alarm.pipe(Effect.as({ status: 'alarm' }))], {
                  concurrency: 'unbounded',
                })
                answers.forEach((answer) => {
                  checkServed(answer)
                  checkFresh(answer, before.failures)
                })
                // One mint flight for the whole burst (its retries included), so at most one new token.
                assert.isAtMost(shopify.mints - before.mints, MINT_MAX_ATTEMPTS, 'a burst minted more than once')
                assert.isAtMost(shopify.appTokens.size - before.tokens, 1, 'a burst got more than one token')
                const tokens = new Set(
                  answers.flatMap((a) => ('session' in a && a.session ? [a.session.accessToken] : [])),
                )
                assert.isAtMost(tokens.size, 1, 'a burst was served different tokens')
                return
              }
              case 'adminCall': {
                // The app uses the token it was last served; Shopify answers 401 if it no longer works.
                const token = served.at(-1)
                if (token !== undefined && !shopify.appTokenLive(token)) {
                  yield* recover(token)
                }
                return
              }
              case 'unauthorized': {
                const token = served.at(-1 - s.back) ?? served.at(-1)
                if (token === undefined) {
                  return
                }
                if (s.via === 'invalidate') {
                  return yield* recover(token)
                }
                tell(token)
                const tokenFp = fps.get(token) ?? ''
                if (s.via === 'report') {
                  yield* core.reportUnauthorized({ shop: SHOP, tokenFp })
                } else {
                  // The library's invalidateAccessToken: the request-start session, stored without its token.
                  yield* core.putSession({ shop: SHOP, session: { shop: SHOP }, issued: { tokenFp } })
                }
                return
              }
              case 'invalidateCache': {
                const result = yield* core.invalidateAndRefresh({ shop: SHOP })
                checkServed(result)
                if (h.store.record === undefined) {
                  assert.strictEqual(result.status, 'failed')
                }
                return
              }
              case 'revokeKey': {
                shopify.revoke(appTokens.kid)
                // The app finds out on its next Admin API call.
                const answer = yield* core.getSession({ shop: SHOP, caller: 'app' })
                checkServed(answer)
                if (answer.status === 'ok' && !shopify.appTokenLive(answer.session.accessToken)) {
                  yield* recover(answer.session.accessToken)
                }
                return
              }
              case 'deployKey':
                appTokens.kid = `sig-kid-${++kids}`
                return
              case 'uninstall':
                return yield* uninstall
              case 'uninstallDuringMint': {
                // The uninstall webhook (and maybe a reinstall's exchange) lands after Shopify processed a mint and
                // before its answer arrives, or after the step if it doesn't mint: the mint must not bring the record
                // back, nor cache its token over the reinstall.
                let landed = false
                shopify.onMinted = Effect.andThen(uninstall, s.reinstall ? exchange : Effect.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      landed = true
                    }),
                  ),
                  Effect.orDie,
                )
                const answer =
                  s.via === 'load'
                    ? yield* core.getSession({ shop: SHOP, caller: 'app' })
                    : yield* core.invalidateAndRefresh({ shop: SHOP })
                shopify.onMinted = undefined
                if (!landed) {
                  yield* uninstall
                  if (s.reinstall) {
                    yield* exchange
                  }
                }
                return checkServed(answer, true)
              }
              case 'destroy':
                yield* core.destroy({ shop: SHOP })
                return
              case 'exchange':
                return yield* exchange
              case 'evict':
                core = yield* h.newCore()
                return
              case 'alarm':
                return yield* core.alarm
              case 'advance':
                h.clock.advance(s.ms)
                return
              case 'advanceTo': {
                const record = h.store.record
                const token = cached()
                const at = {
                  renewAfter: record?.renewAfter,
                  floor: record?.expires === undefined ? undefined : record.expires - HARD_FLOOR,
                  grace: token === undefined ? undefined : shopify.appTokens.get(token)?.expiresAt,
                  expires: record?.expires,
                  retryAt: record?.mintRejected?.retryAt,
                  hold: shopify.mintHoldUntil,
                }[s.target]
                const target = s.target === 'grace' && at !== undefined ? at - APP_CACHE_SERVE_GRACE : at
                if (target !== undefined && target + s.deltaMs > h.clock.now()) {
                  h.clock.advance(target + s.deltaMs - h.clock.now())
                }
                if (s.outage) {
                  // Enough to fail a whole flight: every retry of a 503, or a 429 that is not retried.
                  for (let i = 0; i < (s.outage === 'down' ? MINT_MAX_ATTEMPTS : 1); i++) {
                    shopify.mintFaults.push(s.outage)
                  }
                }
                // A load on the boundary itself.
                const failures = shopify.mintFailures
                const answer = yield* core.getSession({ shop: SHOP, caller: 'app' })
                checkServed(answer)
                return checkFresh(answer, failures)
              }
              case 'mintFault':
                for (let i = 0; i < s.calls; i++) {
                  shopify.mintFaults.push(s.fault)
                }
                return
            }
          })

        const invariants = Effect.gen(function* () {
          yield* h.drain
          const record = h.store.record
          assert.deepStrictEqual(
            h.reports.filter((r) => r.context.kind === 'error').map((r) => r.context),
            [],
            'an unexpected error was reported',
          )
          assert.isTrue(record === undefined || isRecord(record), 'stored a record that fails its schema')
          assert.isAtMost(shopify.maxMintsRunning, 1, 'more than one mint in flight')
          assert.strictEqual(mintsWhileRejected, 0, 'minted while a rejection held')
          assert.strictEqual(h.marker() !== undefined, record !== undefined, 'registry marker out of step')
          // No refresh-token calls: primary mode has no chain.
          assert.strictEqual(shopify.calls, 0, 'presented a refresh or legacy token')
          if (!shopify.installed) {
            assert.isUndefined(record, 'a mint brought back the record of an uninstalled shop')
          }
          const token = cached()
          if (record?.source === 'app_token' && token !== undefined) {
            // The cache holds what Shopify minted, under the key it was minted with, for no longer than it lasts.
            const minted = shopify.appTokens.get(token)
            assert.isDefined(minted, 'cached a token Shopify never minted')
            assert.strictEqual(record.signingKid, minted?.kid, 'cached a token under the wrong key')
            assert.isAtMost(record.expires ?? Infinity, minted?.expiresAt ?? -Infinity, 'cached past its life')
          }
        })

        if (start === 'install') {
          yield* exchange
        } else if (start === 'chainRow') {
          // A refresh-token row left by chain mode: ignored and overwritten by the first mint.
          yield* h.seed()
          h.registry.data.set(`shop-session:${SHOP}`, { value: '', metadata: { since: h.clock.now() } })
        }
        yield* invariants
        for (const s of rolls.map(primaryStepOf)) {
          const mints = shopify.mints
          const hadRecord = h.store.record !== undefined
          yield* step(s)
          // A shop without a record is never minted for.
          if (!hadRecord && s.op !== 'exchange') {
            assert.strictEqual(shopify.mints, mints, `minted for a shop without a record (${s.op})`)
          }
          yield* invariants
        }
        return true
      }),
    { timeout: 120_000, arbitrary: { runs: 200 } },
  )
})
