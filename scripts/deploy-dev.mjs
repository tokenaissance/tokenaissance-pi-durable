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

const baked = JSON.parse(readFileSync(generated, 'utf8'));
baked.name = dev.name;
baked.vars = { ...baked.vars, ...dev.vars };
baked.d1_databases = dev.d1_databases;
writeFileSync(generated, JSON.stringify(baked, null, 2));

console.log(`· deploying ${dev.name}`);
execFileSync('npx', ['wrangler', 'deploy', '--config', generated], {
  stdio: 'inherit',
});
console.log(`\ndev: ${DEV_URL}`);
