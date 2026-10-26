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
baked.name = dev.name;
baked.vars = { ...baked.vars, ...dev.vars };
baked.d1_databases = dev.d1_databases;
// Without this the dev build inherits production's custom domain and takes it over.
baked.routes = dev.routes;
// Structure: the DO classes, their migrations and the container. These live in the
// config file, not in the build output — CI writes only the dev config, so a build
// there merges nothing and the deploy would otherwise ship a Worker with no
// `durable_objects` binding at all ("The SESSION Durable Object binding is missing").
baked.durable_objects = dev.durable_objects;
baked.migrations = dev.migrations;
baked.containers = dev.containers;

// Bindings that name a resource: leaving these from the production build pointed
// dev's self-binding at the production Worker (and would quietly settle credits
// in the wrong environment).
baked.services = dev.services;
baked.browser = dev.browser;
// Worker build id; without it the sandbox object cannot report its version.
baked.version_metadata = dev.version_metadata;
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
