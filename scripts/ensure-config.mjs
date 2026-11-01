#!/usr/bin/env node
/**
 * Add the bindings that carry no secret to a config produced from a CI secret.
 *
 * The deploy workflows receive the whole Wrangler config as a repository secret
 * (`WRANGLER_JSONC`, `WRANGLER_DEV_JSONC`). A secret is a snapshot: when the
 * requirement is added to the repository, the secret keeps describing the old shape and
 * the deployment silently loses the binding. That already happened twice — `browser` and
 * `version_metadata` — and both times the symptom was a field quietly reading `unknown`
 * or `false` in `/api/health`.
 *
 * So the keys that are the same everywhere live here, and the secret only carries what is
 * genuinely environment-specific (names, D1 ids, routes, gateway settings).
 *
 * Usage: node scripts/ensure-config.mjs [wrangler.jsonc]
 */
import { readFileSync, writeFileSync } from 'node:fs';

/**
 * Every Durable Object migration this Worker has published. `migrations` is
 * merged, never replaced: a config coming from an older secret must still list
 * tags an earlier deploy applied, because Wrangler refuses to drop one. Newer
 * tags the secret already carries are kept too — see `mergeMigrations`.
 */
const MIGRATIONS = [
  { tag: 'v1', new_sqlite_classes: ['AgentSession', 'Sandbox'] },
  { tag: 'v2', new_sqlite_classes: ['ConversationWorkspace'] },
  { tag: 'v3', deleted_classes: ['ConversationWorkspace'] },
];

/**
 * Bindings with no values to configure; missing or stale, they are replaced.
 * `name` is the Worker's own name (`config.name`), which the SELF service needs.
 */
const REQUIRED = (name) => ({
  // Worker build id, so a Durable Object can report which script it is running.
  version_metadata: { binding: 'CF_VERSION_METADATA' },
  // Browser Rendering, used by the fetch_url tool.
  browser: { binding: 'BROWSER' },
  // Workers AI, the keyless gateway route (`AI_PROVIDER=gateway-binding`).
  ai: { binding: 'AI' },
  // Worker Loader, the isolated runtime the `exec` tool will load code into
  // (docs/IMPLEMENTATION.md §6, ②). The binding carries no value; the loader id,
  // the inline module and the sub-worker's env are chosen in `exec-worker.ts`.
  worker_loaders: [{ binding: 'LOADER' }],
  // Workspace backups: one bucket, one prefix per conversation.
  r2_buckets: [{ binding: 'BACKUPS', bucket_name: 'tokenaissance-workspaces' }],
  // The Worker itself, bound as a service: a Durable Object cannot write the
  // credit tables, so settlement calls this Worker's request path back over
  // `SELF`. `EGRESS` uses the same service, and is what a loaded exec worker's
  // `globalOutbound` points at: its only network is `/api/agent/egress`, where
  // `assertEgressUrl` decides what may leave. A secret is a snapshot, so both
  // bindings are applied here, not carried.
  services: [
    { binding: 'SELF', service: name },
    { binding: 'EGRESS', service: name },
  ],
  // The structure of this Worker: the two Durable Object classes, their migration and
  // the container. Identical in every environment, and losing them deploys a Worker
  // that answers "The SESSION Durable Object binding is missing".
  durable_objects: {
    bindings: [
      { name: 'SESSION', class_name: 'AgentSession' },
      { name: 'SANDBOX', class_name: 'Sandbox' },
    ],
  },
  migrations: MIGRATIONS,
  containers: [
    {
      class_name: 'Sandbox',
      scheduling_policy: 'durable_object',
      images: { sandbox: { dockerfile: '../../sandbox/Dockerfile' } },
    },
  ],
});

/** Comments out of a JSONC string, leaving string contents untouched. */
function stripComments(text) {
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

const path = process.argv[2] ?? 'wrangler.jsonc';
const raw = readFileSync(path, 'utf8');

let config;
try {
  // Trailing commas are legal in the Wrangler config and illegal in JSON.
  config = JSON.parse(stripComments(raw).replace(/,(\s*[}\]])/g, '$1'));
} catch (error) {
  console.error(`::error::${path} is not readable as JSONC: ${error.message}`);
  process.exit(1);
}

/**
 * The required migrations plus any tag the config already carries beyond them.
 *
 * A secret is a snapshot: replacing the array would drop a tag an earlier
 * deploy applied, and Wrangler refuses to deploy without it. Required
 * definitions win for the tags they name; unknown (newer) tags are kept in the
 * order the config lists them, so a tag published after this script was last
 * edited survives a run.
 */
function mergeMigrations(current, required) {
  const seen = new Set(required.map((migration) => migration.tag));
  const extras = [];
  for (const migration of Array.isArray(current) ? current : []) {
    if (
      !migration ||
      typeof migration.tag !== 'string' ||
      seen.has(migration.tag)
    ) {
      continue;
    }
    seen.add(migration.tag);
    extras.push(migration);
  }
  return [...required, ...extras];
}

const added = [];
const replaced = [];
for (const [key, value] of Object.entries(REQUIRED(config.name))) {
  const current = config[key];
  const next = key === 'migrations' ? mergeMigrations(current, value) : value;
  if (current === undefined) {
    config[key] = next;
    added.push(key);
  } else if (JSON.stringify(current) !== JSON.stringify(next)) {
    config[key] = next;
    replaced.push(key);
  }
}

if (!added.length && !replaced.length) {
  console.log(`· ${path}: required bindings already present`);
  process.exit(0);
}

writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
const describe = [
  ...added.map((k) => `+${k}`),
  ...replaced.map((k) => `~${k}`),
];
console.log(`· ${path}: ${describe.join(' ')}`);
