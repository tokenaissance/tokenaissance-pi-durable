// The workspace backup's decisions, tested without a container.
//
// These are the parts that go wrong quietly: a backup that skips the file the user cares
// about, writes nothing over a good copy, or reports a restore it did not perform. The R2
// and container calls are injected, so the rules can be exercised directly.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  collectWorkspace,
  removalRefusal,
  type WorkspaceFs,
} from '@/core/agent-runtime/workspace-backup';

/** A tiny in-memory filesystem shaped like `Sandbox.readDirectory` / `readFile`. */
function fakeFs(files: Record<string, string | Uint8Array>): WorkspaceFs {
  return {
    async list(path) {
      const prefix = path === '.' || path === '' ? '' : `${path}/`;
      const names = new Map<string, string>();
      for (const key of Object.keys(files)) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf('/');
        names.set(
          slash === -1 ? rest : rest.slice(0, slash),
          slash === -1 ? 'file' : 'directory'
        );
      }
      return [...names].map(([name, type]) => ({ name, type }));
    },
    async read(path) {
      const value = files[path];
      if (value === undefined) throw new Error(`ENOENT ${path}`);
      return typeof value === 'string'
        ? new TextEncoder().encode(value)
        : value;
    },
  };
}

test('a backup copies nested files and skips dependency directories', async () => {
  const result = await collectWorkspace(
    fakeFs({
      'notes/state.txt': 'kept',
      'notes/deep/chart.png': new Uint8Array(72),
      'node_modules/lib/index.js': 'x'.repeat(100),
      '.git/HEAD': 'ref',
      'README.md': '# hi',
    })
  );

  assert.deepEqual(result.files.map((file) => file.path).sort(), [
    'README.md',
    'notes/deep/chart.png',
    'notes/state.txt',
  ]);
  assert.equal(result.bytes, 4 + 72 + 4); // 'kept' + 72-byte png + '# hi'
  // Skipped directories are reported, not dropped silently.
  assert.deepEqual(result.skipped.sort(), ['.git/', 'node_modules/']);
});

test('the caps are applied per file and in total', async () => {
  const big = new Uint8Array(20);
  const perFile = await collectWorkspace(
    fakeFs({ 'a.bin': big, 'b.txt': 'ok' }),
    { maxFileBytes: 10, maxTotalBytes: 1024 }
  );
  assert.deepEqual(
    perFile.files.map((file) => file.path),
    ['b.txt']
  );
  assert.match(perFile.skipped.join(' '), /a\.bin/);

  const total = await collectWorkspace(
    fakeFs({ 'a.txt': '12345678', 'b.txt': '12345678' }),
    { maxFileBytes: 1024, maxTotalBytes: 10 }
  );
  assert.equal(total.files.length, 1);
  assert.match(total.skipped.join(' '), /over the/);
});

test('a file that cannot be read is reported, not fatal', async () => {
  const fs = fakeFs({ 'ok.txt': 'fine' });
  const originalList = fs.list;
  fs.list = async (path) =>
    path === '.'
      ? [
          { name: 'ok.txt', type: 'file' },
          { name: 'gone.txt', type: 'file' },
        ]
      : originalList(path);

  const result = await collectWorkspace(fs);
  assert.deepEqual(
    result.files.map((file) => file.path),
    ['ok.txt']
  );
  assert.deepEqual(result.skipped, ['gone.txt']);
});

test('removal is refused only for a conversation that is running', () => {
  const sessions = [
    { id: '1', busy: true },
    { id: '2', busy: false },
    { id: '3' },
  ];
  assert.equal(removalRefusal(sessions, '1'), 'busy');
  assert.equal(removalRefusal(sessions, '2'), null);
  // An idle conversation (no `busy` flag at all) is removable.
  assert.equal(removalRefusal(sessions, '3'), null);
  // An unknown id is not "busy"; the host decides what a missing conversation means.
  assert.equal(removalRefusal(sessions, 'missing'), null);
});
