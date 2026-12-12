import cloudflare from '@cloudflare/oxlint-config'
import effect from '@chr33s/effected-anti-slop'
import { correctness, recommended } from '@effect/tsgo/oxlint-presets'
import { defineConfig } from 'oxlint'

// Shells are the only modules allowed to reach `cloudflare:*`. Every other `src` file is reachable from the `.` entry,
// which apps load outside workerd, so it may import neither `cloudflare:*` nor a shell (type-only imports are erased).
const SHELLS = ['src/durable-object.ts', 'src/workflow.ts', 'src/platform/**']

export default defineConfig({
  // Effect language-service rules (patched tsgolint, run through `effect-tsgo oxlint`), then anti-slop last: a later
  // config wins on a rule both set.
  extends: [cloudflare, recommended, correctness, effect],
  env: cloudflare.env,
  ignorePatterns: [...cloudflare.ignorePatterns, 'dist/**', '.wrangler/**', '**/.cloudflare/**', '.rehearsal/**'],
  options: { typeAware: true, typeCheck: true },
  rules: {
    // No React here: helpers named use* (useFreshFake) are not hooks.
    'react-hooks/rules-of-hooks': 'off',
    // effect/http and effect/crypto are marked unstable; `effect` is pinned to an exact version instead.
    'effecttsgo/unstable-api-usage': 'off',
  },
  overrides: [
    {
      // CLIs print by design.
      files: ['scripts/**'],
      rules: { 'no-console': 'off' },
    },
    {
      files: ['src/**/*.ts'],
      excludeFiles: SHELLS,
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                regex: '^cloudflare:',
                allowTypeImports: true,
                message: 'Only the Durable Object / Workflow shells may import cloudflare:*',
              },
              {
                regex: String.raw`(^|/)(durable-object|workflow|platform)(\.js|/|$)`,
                allowTypeImports: true,
                message: 'The . entry must not reach the shells',
              },
            ],
          },
        ],
      },
    },
  ],
})
