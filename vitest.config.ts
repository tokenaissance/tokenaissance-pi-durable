// Tests that need a real runtime: Durable Object storage, R2, D1, version metadata.
//
// The pure-function suite runs under `node --test`; this pool boots workerd with the
// bindings from `wrangler.test.jsonc` — which is what a missing binding looks like in CI.
// `cloudflareTest` is the v0.23 plugin API (the `/config` helper is gone).
import { fileURLToPath } from 'node:url';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const src = fileURLToPath(new URL('./src', import.meta.url));

export default defineConfig({
  resolve: { alias: { '@': src } },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.test.jsonc' },
      miniflare: { compatibilityFlags: ['nodejs_compat'] },
    }),
  ],
  test: {
    include: ['tests/workers/**/*.test.ts'],
  },
});
