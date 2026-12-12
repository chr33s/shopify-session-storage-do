// Builds the staging Worker for `cf build` / `cf deploy`. The Worker's configuration is cloudflare.config.ts.
import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({ plugins: [cloudflare()] })
