#!/usr/bin/env node
// The CI workflow, run here.
//
// `.github/workflows/ci.yml` cannot run while the repository's Actions minutes are
// unavailable, and a pipeline nobody can execute is a pipeline nobody trusts. This
// script runs the same steps in the same order, from the same package scripts, so a
// green local run means the same thing a green CI run would.
//
//   node scripts/ci-local.mjs            the CI workflow
//   node scripts/ci-local.mjs --containers   plus verify:sandbox (needs Docker)
//   node scripts/ci-local.mjs --skip-install
//
// Differences from ci.yml, on purpose: it writes a placeholder `.env.development`
// with CI values; here the real one is used, because overwriting a working file to
// prove a build is a worse trade.
import { spawnSync } from 'node:child_process';

const argv = new Set(process.argv.slice(2));
const containers = argv.has('--containers');
const skipInstall = argv.has('--skip-install');

const steps = [
  ...(skipInstall
    ? []
    : [['install', 'pnpm', ['install', '--frozen-lockfile']]]),
  ['money path tests', 'pnpm', ['test:money']],
  ['build', 'pnpm', ['cf:build']],
  ['types', 'npx', ['tsc', '--noEmit', '-p', 'tsconfig.json']],
  ['agent tests', 'pnpm', ['test:agent']],
  ['worker runtime tests', 'pnpm', ['test:workers']],
  ['vcs MCP tests', 'pnpm', ['test:vcs']],
  ['OAuth tests', 'pnpm', ['test:oauth']],
  ['formatting', 'pnpm', ['format:check']],
  ...(containers ? [['container checks', 'pnpm', ['verify:sandbox']]] : []),
];

const fail = [];
for (const [name, cmd, args] of steps) {
  process.stdout.write(`\n=== ${name} ===\n`);
  const started = Date.now();
  const result = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  if (result.status === 0) {
    console.log(`PASS ${name} (${seconds}s)`);
  } else {
    console.log(`FAIL ${name} (${seconds}s, exit ${result.status})`);
    fail.push(name);
  }
}

console.log();
if (fail.length) {
  console.log(
    `${steps.length - fail.length}/${steps.length} passed — failed: ${fail.join(', ')}`
  );
  process.exit(1);
}
console.log(
  `${steps.length}/${steps.length} passed${containers ? ' (containers included)' : ''}`
);
if (!containers)
  console.log('run with --containers to include verify:sandbox (needs Docker)');
