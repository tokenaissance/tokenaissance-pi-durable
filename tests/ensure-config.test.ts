import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The deploy workflows carry the Wrangler config in a secret, which goes stale.
// `ensure-config.mjs` fills in the fixed bindings — without dropping migration
// tags the secret already published, because Wrangler refuses to deploy when an
// applied tag disappears from the list.
const directory = await mkdtemp(join(tmpdir(), 'tokenaissance-ensure-config-'));
const patcher = fileURLToPath(
  new URL('../scripts/ensure-config.mjs', import.meta.url)
);

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

const v1 = { tag: 'v1', new_sqlite_classes: ['AgentSession', 'Sandbox'] };
const v2 = { tag: 'v2', new_sqlite_classes: ['ConversationWorkspace'] };
const v3 = { tag: 'v3', deleted_classes: ['ConversationWorkspace'] };

async function ensureConfig(name: string, migrations: unknown[]) {
  const path = join(directory, `${name}.json`);
  await writeFile(
    path,
    `${JSON.stringify({ name: `tokenaissance-${name}`, migrations }, null, 2)}\n`
  );
  execFileSync(process.execPath, [patcher, path], { stdio: 'pipe' });
  return JSON.parse(await readFile(path, 'utf8'));
}

const tags = (config: { migrations: { tag: string }[] }) =>
  config.migrations.map((migration) => migration.tag);

test('a published migration list survives the patcher', async () => {
  const config = await ensureConfig('published', [v1, v2, v3]);
  assert.deepEqual(tags(config), ['v1', 'v2', 'v3']);
});

test('the patcher adds published tags a stale config is missing', async () => {
  const config = await ensureConfig('stale', [v1]);
  assert.deepEqual(tags(config), ['v1', 'v2', 'v3']);
});

test('a migration tag the patcher does not know yet is preserved', async () => {
  const v4 = { tag: 'v4', deleted_classes: ['SomethingElse'] };
  const config = await ensureConfig('future', [v1, v2, v3, v4]);
  assert.deepEqual(tags(config), ['v1', 'v2', 'v3', 'v4']);
  assert.deepEqual(config.migrations.at(-1), v4);
});
