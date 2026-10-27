// The workspace backup's decisions, tested without a container.
//
// These are the parts that go wrong quietly: a backup that skips the file the user cares
// about, writes nothing over a good copy, or reports a restore it did not perform. The R2
// and container calls are injected, so the rules can be exercised directly.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { removalRefusal } from '@/core/agent-runtime/removal';
import {
  collectWorkspace,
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

test('an inline code path becomes a figure, and code stays code', async () => {
  const MarkdownIt = (await import('markdown-it')).default;
  const { inlineImagePath, inlineImagePreviews } =
    await import('@/components/agent/binary');
  const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
  const render = (text: string) => inlineImagePreviews(md.render(text), '7');

  assert.equal(inlineImagePath('chart.png'), 'chart.png');
  assert.equal(
    inlineImagePath('/workspace/out/chart.png'),
    '/workspace/out/chart.png'
  );
  assert.equal(inlineImagePath('notes.md'), null);
  assert.equal(inlineImagePath('see chart.png'), null);
  assert.equal(inlineImagePath('https://x.test/a.png'), null);

  // A path that ends its paragraph becomes a captioned figure, linked to the full file.
  const figure = render('**File:** `chart.png`');
  assert.match(figure, /<figure class="agent-inline-figure">/);
  assert.match(
    figure,
    /<a href="\/api\/agent\/sessions\/7\/files\?path=chart\.png"/
  );
  assert.match(figure, /<figcaption><code>chart\.png<\/code><\/figcaption>/);
  // Decorative alt: the caption already carries the name.
  assert.match(figure, /alt=""/);

  // A fenced block is an example, not a reference.
  assert.doesNotMatch(render('```\nchart.png\n```'), /agent-inline-figure/);
  // Mid-sentence paths stay code: an image between two words breaks the line.
  assert.doesNotMatch(render('Run `chart.png` now'), /agent-inline-figure/);
  // Without a conversation there is no endpoint to point at.
  assert.equal(
    inlineImagePreviews('<p><code>chart.png</code></p>', undefined),
    '<p><code>chart.png</code></p>'
  );
});

test('a backup refuses to overwrite a good manifest with an empty one', async () => {
  const {
    shouldWriteManifest,
    parseDuBytes,
    MAX_WORKSPACE_BYTES,
    WorkspaceFullError,
  } = await import('@/core/agent-runtime/workspace-backup');

  // The rule that once destroyed the only copy of a conversation's work.
  assert.equal(shouldWriteManifest(0, true), false);
  assert.equal(shouldWriteManifest(0, false), true);
  assert.equal(shouldWriteManifest(3, true), true);
  assert.equal(shouldWriteManifest(3, false), true);

  // `du -sb` prints "<bytes>\t<path>"; anything unparseable reads as zero, not NaN.
  assert.equal(parseDuBytes('12345\t/workspace\n'), 12345);
  assert.equal(parseDuBytes(''), 0);
  assert.equal(parseDuBytes('du: cannot access'), 0);

  const error = new WorkspaceFullError(MAX_WORKSPACE_BYTES + 1024);
  assert.equal(error.name, 'WorkspaceFullError');
  assert.match(error.message, /Delete files to continue/);
});
