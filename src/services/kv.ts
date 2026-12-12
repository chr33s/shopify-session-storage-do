// KV namespaces the object writes besides its own storage: the registry of installed shops and the legacy
// `KVSessionStorage` sessions it imports from.

import { Context, Effect, Layer } from 'effect'

import { parseLegacySession } from '../core/record.js'
import type { LegacyParse } from '../core/record.js'
import { KvError } from '../errors.js'
import { LEGACY_OFFLINE_PREFIX, LEGACY_SHOP_LIST_PREFIX } from '../types.js'
import type { KVNamespaceLike } from '../types.js'

/** One KV call, failing with KvError. */
export const kvCall = <A>(op: KvError['op'], run: () => Promise<A>): Effect.Effect<A, KvError> =>
  Effect.tryPromise({ try: run, catch: (cause) => new KvError({ op, cause }) })

export class Registry extends Context.Service<
  Registry,
  {
    putMarker(since: number): Effect.Effect<void, KvError>
    readonly deleteMarker: Effect.Effect<void, KvError>
  }
>()('@chr33s/shopify-session-storage-do/Registry') {
  static layer(shop: string, registry: { readonly kv: KVNamespaceLike; readonly prefix: string }) {
    const key = registry.prefix + shop
    return Layer.succeed(
      Registry,
      Registry.of({
        putMarker: (since) => kvCall('put', () => registry.kv.put(key, '', { metadata: { since } })),
        deleteMarker: kvCall('delete', () => registry.kv.delete(key)),
      }),
    )
  }
}

export class LegacyStore extends Context.Service<
  LegacyStore,
  {
    /** Whether a legacy namespace is configured right now (the option is read on every use). */
    readonly enabled: Effect.Effect<boolean>
    /** The `offline_<shop>` session, parsed; `absent` when import is off. */
    readonly read: Effect.Effect<LegacyParse, KvError>
    /** Deletes the session and its shop-list entry; nothing when import is off. */
    readonly deleteKeys: Effect.Effect<void, KvError>
  }
>()('@chr33s/shopify-session-storage-do/LegacyStore') {
  static layer(shop: string, legacyKv: () => KVNamespaceLike | undefined) {
    return Layer.succeed(
      LegacyStore,
      LegacyStore.of({
        enabled: Effect.sync(() => legacyKv() !== undefined),
        read: Effect.suspend(() => {
          const kv = legacyKv()
          if (!kv) {
            return Effect.succeed<LegacyParse>({ kind: 'absent' })
          }
          return kvCall('get', async (): Promise<LegacyParse> => {
            try {
              return parseLegacySession(await kv.get(LEGACY_OFFLINE_PREFIX + shop, 'json'), shop)
            } catch (error) {
              // KV's json reader throws SyntaxError on a value that isn't JSON: a bad value, not a failed read.
              if (error instanceof SyntaxError) {
                return { kind: 'invalid', code: 'not_json' }
              }
              throw error
            }
          })
        }),
        deleteKeys: Effect.suspend(() => {
          const kv = legacyKv()
          if (!kv) {
            return Effect.void
          }
          return Effect.all(
            [
              kvCall('delete', () => kv.delete(LEGACY_OFFLINE_PREFIX + shop)),
              kvCall('delete', () => kv.delete(LEGACY_SHOP_LIST_PREFIX + shop)),
            ],
            { concurrency: 'unbounded', discard: true },
          )
        }),
      }),
    )
  }
}
