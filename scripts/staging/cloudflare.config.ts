import { bindings, defineConfig, exports } from 'cf/config'

// Staging Worker for the rotation Workflow rehearsal (scripts/staging/README.md). Not an app.
// SHOP_SESSIONS and ROTATE_SECRETS stay env bindings (not ctx.exports): the package's Workflow takes the namespace
// from env, as an app's would.

export default defineConfig({
  worker: {
    name: 'shop-sessions-staging',
    compatibilityDate: '2026-10-01',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: './worker.ts',
    workersDev: true,
    // A rehearsal can't wait 90 days for the keyring flow's census (KEYRING_RETENTION).
    observability: {
      enabled: true,
    },
    env: {
      KEYRING_RETENTION: bindings.text('2 minutes'),
      // Uploaded by `npm run staging -- deploy` (operate.ts) with each deploy.
      SHOPIFY_API_KEY: bindings.secret(),
      SHOPIFY_API_SECRET: bindings.secret(),
      SHOPIFY_SESSION_ENCRYPTION_KEYS: bindings.secret(),
      OPERATOR_TOKEN: bindings.secret(),
      // Fill in with the id `npm run staging:kv` prints.
      SESSION: bindings.kv({
        id: 'REPLACE_WITH_KV_ID',
      }),
      SHOP_SESSIONS: bindings.durableObject({
        worker: 'shop-sessions-staging',
        exportName: 'ShopSessions',
      }),
      ROTATE_SECRETS: bindings.workflow({
        name: 'rotate-secrets-staging',
        worker: 'shop-sessions-staging',
        exportName: 'RotateSecrets',
      }),
    },
    exports: {
      ShopSessions: exports.durableObject({
        storage: 'sqlite',
      }),
      RotateSecrets: exports.workflow({
        name: 'rotate-secrets-staging',
      }),
    },
  },
})
