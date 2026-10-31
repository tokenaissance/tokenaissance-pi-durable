// The deploy gate: a config without the workspace binding or its v2 migration
// deploys a Worker whose Computer flag silently falls back to the container
// tools. Each case removes exactly one piece, so a validator that checks only
// `durable_objects` cannot pass the migration cases, and vice versa.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { assertConfigFile, configProblems } from '../scripts/check-config.mjs';

interface Binding {
  name: string;
  class_name: string;
}

interface Migration {
  tag: string;
  new_sqlite_classes: string[];
}

interface Config {
  durable_objects: { bindings: Binding[] };
  migrations: Migration[];
}

const CORRECT: Config = {
  durable_objects: {
    bindings: [
      { name: 'SESSION', class_name: 'AgentSession' },
      { name: 'SANDBOX', class_name: 'Sandbox' },
      { name: 'WORKSPACE', class_name: 'ConversationWorkspace' },
    ],
  },
  migrations: [
    { tag: 'v1', new_sqlite_classes: ['AgentSession', 'Sandbox'] },
    { tag: 'v2', new_sqlite_classes: ['ConversationWorkspace'] },
  ],
};

/** Write one mutated config to a temp directory, cleaned up after the test. */
function writeConfig(t: TestContext, mutate: (config: Config) => void): string {
  const config = structuredClone(CORRECT);
  mutate(config);
  const dir = mkdtempSync(join(tmpdir(), 'check-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'wrangler.jsonc');
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return path;
}

test('accepts a config with all three bindings and both migrations', (t) => {
  assert.deepEqual(configProblems(CORRECT), []);
  assert.doesNotThrow(() => assertConfigFile(writeConfig(t, () => {})));
});

test('rejects a config without the WORKSPACE binding', (t) => {
  const path = writeConfig(t, (config) => {
    config.durable_objects.bindings = config.durable_objects.bindings.filter(
      (binding) => binding.name !== 'WORKSPACE'
    );
  });
  assert.throws(
    () => assertConfigFile(path),
    /durable_objects\.bindings is missing WORKSPACE \(ConversationWorkspace\)/
  );
});

test('rejects a config without the v2 migration', (t) => {
  const path = writeConfig(t, (config) => {
    config.migrations = config.migrations.filter(
      (migration) => migration.tag !== 'v2'
    );
  });
  assert.throws(
    () => assertConfigFile(path),
    /migrations is missing v2 \(ConversationWorkspace\)/
  );
});

test('rejects a config that adds v2 but drops v1', (t) => {
  const path = writeConfig(t, (config) => {
    config.migrations = config.migrations.filter(
      (migration) => migration.tag !== 'v1'
    );
  });
  assert.throws(
    () => assertConfigFile(path),
    /migrations is missing v1 \(AgentSession, Sandbox\)/
  );
});

test('rejects a v1 that declares only one of its SQLite classes', (t) => {
  const path = writeConfig(t, (config) => {
    const v1 = config.migrations.find((migration) => migration.tag === 'v1');
    assert.ok(v1);
    v1.new_sqlite_classes = ['AgentSession'];
  });
  assert.throws(
    () => assertConfigFile(path),
    /migrations v1 is missing new_sqlite_classes Sandbox/
  );
});

test('rejects a binding with the wrong class name', (t) => {
  const path = writeConfig(t, (config) => {
    const workspace = config.durable_objects.bindings.find(
      (binding) => binding.name === 'WORKSPACE'
    );
    assert.ok(workspace);
    workspace.class_name = 'Workspace';
  });
  assert.throws(
    () => assertConfigFile(path),
    /durable_objects\.bindings WORKSPACE binds Workspace, expected ConversationWorkspace/
  );
});
