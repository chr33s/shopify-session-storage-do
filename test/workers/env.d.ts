import type { Env as TestEnv } from './entry.js'

declare global {
  namespace Cloudflare {
    // Declaration merging: the test Env becomes the global one.
    // oxlint-disable-next-line typescript/no-empty-object-type
    interface Env extends TestEnv {}
  }
}
