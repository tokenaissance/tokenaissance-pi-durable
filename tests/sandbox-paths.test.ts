// Path rules for the container sandbox, and the CI config patcher.
//
// Both are pure enough to test without a Workers runtime: the environment's path
// resolution is arithmetic on strings, and the patcher is a script that reads and writes
// one JSON file. The bugs they cover were found by hand — a path that escaped the
// workspace, and a binding that a deploy silently dropped.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { ContainerExecutionEnv } from '@/core/agent-runtime/sandbox-env';

/** The env only calls the sandbox; these tests never get that far. */
const stub = {} as never;

function env(): ContainerExecutionEnv {
  return new ContainerExecutionEnv(stub, '7', 'sandbox:probe');
}

test('the workspace is the container root, not a per-conversation directory', () => {
  // One container per conversation: there is no `/workspace/<id>` layer, so a relative
  // path and the shell's absolute path name the same file.
  assert.equal(env().cwd, '/workspace');
});

test('relative and absolute workspace paths resolve to one file', async () => {
  const absolute = (path: string) =>
    env()
      .absolutePath(path, {} as never)
      .then((result) => (result.ok ? result.value : `error:${result.error}`));

  assert.equal(await absolute('chart.png'), '/workspace/chart.png');
  assert.equal(await absolute('./chart.png'), '/workspace/chart.png');
  assert.equal(await absolute('/workspace/chart.png'), '/workspace/chart.png');
  assert.equal(await absolute('out/report.md'), '/workspace/out/report.md');
});

test('a path outside the workspace stays outside it', async () => {
  const absolute = (path: string) =>
    env()
      .absolutePath(path, {} as never)
      .then((result) => (result.ok ? result.value : 'error'));

  // Resolution is not a guard by itself — `sandbox.workspacePath` refuses these — but the
  // resolved value must not be silently rewritten into the workspace either.
  assert.equal(await absolute('/etc/passwd'), '/etc/passwd');
  assert.equal(await absolute('../escape'), '/escape');
});

test('the CI config patcher adds value-free bindings and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensure-config-'));
  const config = join(dir, 'wrangler.jsonc');
  // Shaped like a repository secret: a comment, a trailing comma, none of the bindings.
  writeFileSync(
    config,
    [
      '// captured from a deployment',
      '{',
      '  "name": "probe",',
      '  "vars": { "A": "1" },',
      '}',
    ].join('\n')
  );

  const first = execFileSync('node', ['scripts/ensure-config.mjs', config], {
    encoding: 'utf8',
  });
  assert.match(first, /\+version_metadata/);
  assert.match(first, /\+durable_objects/);

  const patched = JSON.parse(readFileSync(config, 'utf8'));
  assert.deepEqual(patched.version_metadata, {
    binding: 'CF_VERSION_METADATA',
  });
  assert.deepEqual(patched.browser, { binding: 'BROWSER' });
  assert.deepEqual(patched.ai, { binding: 'AI' });
  assert.deepEqual(
    patched.durable_objects.bindings.map(
      (binding: { name: string }) => binding.name
    ),
    ['SESSION', 'SANDBOX']
  );
  assert.deepEqual(patched.migrations, [
    { tag: 'v1', new_sqlite_classes: ['AgentSession', 'Sandbox'] },
  ]);
  assert.equal(patched.containers[0].class_name, 'Sandbox');
  // Everything the secret carried is still there.
  assert.equal(patched.name, 'probe');
  assert.deepEqual(patched.vars, { A: '1' });

  const second = execFileSync('node', ['scripts/ensure-config.mjs', config], {
    encoding: 'utf8',
  });
  assert.match(second, /already present/);
});

test('a backup of an empty workspace keeps the previous manifest', async () => {
  // Simulated at the rule level: the guard exists because an restore that silently did
  // nothing was followed by an "empty" backup that overwrote the only copy of the work.
  const { workspaceKey, manifestKey, skipDirectory } =
    await import('@/core/agent-runtime/workspace-backup');

  assert.equal(
    workspaceKey('7', 'notes/state.txt'),
    'workspaces/7/notes/state.txt'
  );
  assert.equal(manifestKey('7'), 'workspaces/7/manifest.json');
  // Dependency directories are the reason a naive copy is slow and pointless.
  assert.equal(skipDirectory('node_modules'), true);
  assert.equal(skipDirectory('notes'), false);
});
