#!/usr/bin/env node
/**
 * Build and deploy the dev environment.
 *
 * The client bundle bakes `VITE_APP_URL` at build time, so a dev deployment needs
 * its own build, not a redeploy of the production artifact. This script:
 *
 *   1. builds with the dev URL (unless --skip-build, when CI already did),
 *   2. rewrites the generated `.output/server/wrangler.json` (name, D1, URL) from
 *      `wrangler.dev.jsonc`,
 *   3. deploys that config,
 *   4. restores the generated file to the production shape.
 *
 * Usage: pnpm cf:deploy:dev
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const DEV_URL = 'https://tokenaissance-pi-durable-dev.sakurainlab.workers.dev';
const generated = '.output/server/wrangler.json';

const dev = JSON.parse(
  readFileSync('wrangler.dev.jsonc', 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,\s*([}\]])/g, '$1')
);

console.log('· building with the dev URL');
execFileSync('pnpm', ['cf:build'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    VITE_APP_URL: DEV_URL,
    VITE_APP_NAME: 'Tokenaissance',
  },
});

const original = readFileSync(generated, 'utf8');
const baked = JSON.parse(original);

/**
 * The dev config is authoritative for everything the build does not produce.
 *
 * Enumerating keys one at a time lost a binding every time a new one was added — first
 * `durable_objects`, then `ai` — because CI builds without a production config, so the
 * generated file carries only what Vite/Nitro wrote. Copying every non-build key makes
 * the dev config the single source and stops that class of miss.
 */
const BUILD_OWNED = new Set(['main', 'assets', 'no_bundle', 'rules']);
for (const [key, value] of Object.entries(dev)) {
  if (BUILD_OWNED.has(key)) continue;
  if (key === 'vars') {
    baked.vars = { ...baked.vars, ...dev.vars };
    continue;
  }
  baked[key] = value;
}
writeFileSync(generated, JSON.stringify(baked, null, 2));

console.log(`· deploying ${dev.name}`);
try {
  execFileSync('npx', ['wrangler', 'deploy', '--config', generated], {
    stdio: 'inherit',
  });
} finally {
  // Restore even when the deploy fails: a root-level `wrangler deploy` would
  // otherwise ship the dev Worker name and route to production.
  writeFileSync(generated, original);
}

console.log(`\ndev: ${DEV_URL}`);
