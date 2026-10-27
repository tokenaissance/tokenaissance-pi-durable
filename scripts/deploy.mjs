#!/usr/bin/env node
/**
 * Build and deploy one environment. The only entry point.
 *
 * `pnpm cf:deploy` deploys production; `pnpm cf:deploy --mode=dev` deploys dev.
 * Both do the same four things, in the same order, through the same validation:
 *
 *   1. read the environment's `.env.<mode>` and require a valid public URL,
 *   2. build with that URL, unless --skip-build (CI builds earlier, to fail fast),
 *   3. for dev, rewrite the generated Worker config so the dev name, D1 binding
 *      and route win over what the build produced,
 *   4. deploy with `--var VITE_APP_URL`, so the bundle and the runtime var agree.
 *
 * Usage — the target is positional and defaults to dev, so the command with no
 * arguments can never reach production by accident:
 *
 *   pnpm cf:deploy            # dev
 *   pnpm cf:deploy prod       # production
 *   pnpm cf:deploy dev --skip-build
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { loadEnvFile, requirePublicUrl } from './lib/env-file.mjs';

const MODES = {
  dev: {
    envFile: '.env.development',
    // The dev Worker has its own name, D1 database and route.
    config: 'wrangler.dev.jsonc',
    rewriteGenerated: true,
  },
  prod: {
    envFile: '.env.production',
    config: 'wrangler.jsonc',
    rewriteGenerated: false,
  },
};

const args = process.argv.slice(2);
// The target is positional and defaults to dev: a bare `cf:deploy` must not be
// able to reach production by accident.
const modeArg = args.find((arg) => !arg.startsWith('--')) ?? 'dev';
const skipBuild = args.includes('--skip-build');
const dryRun = args.includes('--dry-run');

const mode = MODES[modeArg];
if (!mode) {
  console.error(
    `unknown target "${modeArg}"; expected ${Object.keys(MODES).join(' or ')}`
  );
  process.exit(1);
}

// The public URL is the deployment's identity: the client bundle bakes it, and
// the discovery document's `resource` is built from it at runtime. Reading one
// file and passing the value to both is what keeps them from drifting.
const fileEnv = loadEnvFile(mode.envFile);
const fromEnv = process.env.VITE_APP_URL;
let publicUrl;
try {
  publicUrl = requirePublicUrl(
    { VITE_APP_URL: fromEnv ?? fileEnv.VITE_APP_URL },
    fromEnv ? 'the environment' : mode.envFile
  );
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}

const generated = '.output/server/wrangler.json';

if (!skipBuild) {
  console.log(`· [${modeArg}] building with ${publicUrl}`);
  execFileSync('pnpm', ['cf:build'], {
    stdio: 'inherit',
    env: { ...fileEnv, ...process.env, VITE_APP_URL: publicUrl },
  });
}

/** Read a JSONC config: comments out, trailing commas tolerated. */
function readJsonc(path) {
  return JSON.parse(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
      .replace(/,\s*([}\]])/g, '$1')
  );
}

let original = null;
let configArgs = [];

if (mode.rewriteGenerated) {
  if (!existsSync(mode.config)) {
    console.error(`${mode.config} is missing; ${modeArg} needs it`);
    process.exit(1);
  }
  const config = readJsonc(mode.config);
  original = readFileSync(generated, 'utf8');
  const baked = JSON.parse(original);

  /**
   * The mode's config is authoritative for everything the build does not
   * produce. Enumerating keys one at a time lost a binding every time a new one
   * was added — first `durable_objects`, then `ai` — because CI builds without a
   * production config, so the generated file carries only what Vite/Nitro wrote.
   */
  const BUILD_OWNED = new Set(['main', 'assets', 'no_bundle', 'rules']);
  for (const [key, value] of Object.entries(config)) {
    if (BUILD_OWNED.has(key)) continue;
    if (key === 'vars') {
      baked.vars = { ...baked.vars, ...config.vars };
      continue;
    }
    baked[key] = value;
  }
  writeFileSync(generated, JSON.stringify(baked, null, 2));
  configArgs = ['--config', generated];
  console.log(`· [${modeArg}] deploying ${config.name}`);
} else {
  if (!existsSync(mode.config)) {
    console.error(`${mode.config} is missing; production needs it`);
    process.exit(1);
  }
  console.log(`· [${modeArg}] deploying ${mode.config}`);
}

try {
  execFileSync(
    'npx',
    [
      'wrangler',
      'deploy',
      ...configArgs,
      '--var',
      `VITE_APP_URL:${publicUrl}`,
      ...(dryRun ? ['--dry-run'] : []),
    ],
    { stdio: 'inherit' }
  );
} finally {
  // Restore even when the deploy fails: a later root-level `wrangler deploy`
  // would otherwise ship the dev Worker name and route to production.
  if (original !== null) writeFileSync(generated, original);
}

console.log(`\n${modeArg}: ${publicUrl}`);
