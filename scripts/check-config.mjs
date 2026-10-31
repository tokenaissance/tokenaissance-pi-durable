#!/usr/bin/env node
/**
 * The deployable shape of the Worker: the three Durable Object bindings and the
 * two migrations that create their SQLite storage.
 *
 * `scripts/deploy.mjs` refuses to deploy a config without them, `scripts/ci-local.mjs`
 * runs the same check as a step, and `tests/check-config.test.ts` removes each piece
 * on purpose. The error names the missing piece: a `wrangler deploy` that is green
 * while `WORKSPACE` or `v2` is absent silently degrades the Computer flag to the
 * container tools (docs/COMPUTER_PLAN.md §3).
 *
 * Usage: node scripts/check-config.mjs [wrangler.jsonc]
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Binding name → the class it must expose. */
export const DO_BINDINGS = [
  ['SESSION', 'AgentSession'],
  ['SANDBOX', 'Sandbox'],
  ['WORKSPACE', 'ConversationWorkspace'],
];

/**
 * Migration tag → the classes it must create, in order. `v1` has to stay even
 * after `v2`: dropping it makes Wrangler treat the existing classes as new and
 * refuses the deploy.
 */
export const MIGRATIONS = [
  { tag: 'v1', classes: ['AgentSession', 'Sandbox'] },
  { tag: 'v2', classes: ['ConversationWorkspace'] },
];

/** Comments out of a JSONC string, leaving string contents untouched. */
export function stripComments(text) {
  let out = '';
  let inString = false;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inLine) {
      if (c === '\n') {
        inLine = false;
        out += c;
      }
      continue;
    }
    if (inBlock) {
      if (c === '*' && next === '/') {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === '\\') {
        out += next ?? '';
        i += 1;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === '/' && next === '/') {
      inLine = true;
      i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      inBlock = true;
      i += 1;
      continue;
    }
    out += c;
  }
  return out;
}

/** Parse a Wrangler JSONC string; trailing commas are legal there, not in JSON. */
export function parseJsonc(text) {
  return JSON.parse(stripComments(text).replace(/,(\s*[}\]])/g, '$1'));
}

/** Read and parse one config, naming the path in any failure. */
export function readConfig(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`${path} is not readable: ${error.message}`);
  }
  try {
    return parseJsonc(raw);
  } catch (error) {
    throw new Error(`${path} is not readable as JSONC: ${error.message}`);
  }
}

/**
 * Everything wrong with one parsed config, in the order it would bite.
 * An empty array means it is safe to deploy.
 */
export function configProblems(config) {
  const problems = [];

  const bindings = config?.durable_objects?.bindings;
  if (!Array.isArray(bindings)) {
    problems.push('durable_objects.bindings is missing');
  } else {
    for (const [name, className] of DO_BINDINGS) {
      const binding = bindings.find((entry) => entry?.name === name);
      if (!binding) {
        problems.push(
          `durable_objects.bindings is missing ${name} (${className})`
        );
      } else if (binding.class_name !== className) {
        problems.push(
          `durable_objects.bindings ${name} binds ` +
            `${binding.class_name ?? 'no class_name'}, expected ${className}`
        );
      }
    }
  }

  const migrations = config?.migrations;
  if (!Array.isArray(migrations)) {
    problems.push('migrations is missing');
    return problems;
  }
  for (const { tag, classes } of MIGRATIONS) {
    const migration = migrations.find((entry) => entry?.tag === tag);
    if (!migration) {
      problems.push(`migrations is missing ${tag} (${classes.join(', ')})`);
      continue;
    }
    const declared = Array.isArray(migration.new_sqlite_classes)
      ? migration.new_sqlite_classes
      : [];
    for (const className of classes) {
      if (!declared.includes(className)) {
        problems.push(
          `migrations ${tag} is missing new_sqlite_classes ${className}`
        );
      }
    }
  }
  return problems;
}

/** Throwing form for callers that only need a pass/fail gate. */
export function assertConfigFile(path) {
  const config = readConfig(path);
  const problems = configProblems(config);
  if (problems.length) {
    throw new Error(`${path}: ${problems.join('; ')}`);
  }
  return config;
}

function main(argv) {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(
      'Usage: node scripts/check-config.mjs [wrangler.jsonc]\n\n' +
        'Asserts that durable_objects.bindings has SESSION (AgentSession),\n' +
        'SANDBOX (Sandbox) and WORKSPACE (ConversationWorkspace), and that\n' +
        'migrations has v1 (AgentSession, Sandbox) and v2\n' +
        '(ConversationWorkspace). Exits non-zero naming the missing piece.\n'
    );
    return;
  }
  const path = argv[0] ?? 'wrangler.jsonc';
  try {
    assertConfigFile(path);
    const names = DO_BINDINGS.map(([name]) => name).join('/');
    const tags = MIGRATIONS.map(({ tag }) => tag).join('+');
    console.log(`· ${path}: ${names}, migrations ${tags}`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main(process.argv.slice(2));
}
