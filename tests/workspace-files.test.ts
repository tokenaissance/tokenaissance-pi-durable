// The rules the workspace browser and its API route share.
//
// The caps, because the panel refuses a download the route would also refuse — one
// number, not two that drift. The preview allow-list, because it is a security
// boundary: a file served inline renders on this origin, and an SVG can carry script,
// so it must never be in the inline set. And the route's decisions, because ownership,
// the upload quota and restore-before-read are the three ways an empty listing used to
// look like the truth.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationIn } from '@/server/agent/session-gateway';

// The validator and the request decisions live with the route they guard; importing
// them is what keeps this suite about the rule instead of a copy of it.
import type { SandboxRpc } from '@/core/agent-runtime/sandbox-rpc';
import {
  formatBytes,
  isWorkspacePreviewImage,
  WORKSPACE_DOWNLOAD_MAX_BYTES,
  WORKSPACE_MAX_ENTRIES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  WORKSPACE_PREVIEW_TYPES,
  WORKSPACE_TOTAL_MAX_BYTES,
  workspaceExtension,
  workspaceFileUrl,
  workspaceListUrl,
  workspaceQuotaBytes,
} from '@/lib/workspace-files';

import {
  readBodyAtMost,
  serveWorkspaceRequest,
  workspacePathParam,
  type WorkspaceRequestInput,
} from '../src/routes/api/agent/sessions/$id/files';

test('only raster images are shown inline', () => {
  for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif']) {
    assert.equal(
      isWorkspacePreviewImage(`out/chart.${ext.toUpperCase()}`),
      true
    );
  }
  // An SVG is a document that can carry script; it downloads like any other file.
  assert.equal(isWorkspacePreviewImage('logo.svg'), false);
  assert.equal(isWorkspacePreviewImage('notes.md'), false);
  assert.equal(isWorkspacePreviewImage('README'), false);
  assert.equal('svg' in WORKSPACE_PREVIEW_TYPES, false);
});

test('an extension is the name suffix, not a dotfile or a path segment', () => {
  assert.equal(workspaceExtension('dir.v2/chart.png'), 'png');
  // A dotfile has a dot but no extension; `.env` must not read as type "env".
  assert.equal(workspaceExtension('.env'), '');
  assert.equal(workspaceExtension('noext'), '');
  assert.equal(workspaceExtension('a/b/'), '');
});

test('the listing URL keeps the root and a nested directory distinct', () => {
  assert.equal(workspaceListUrl('s1', ''), '/api/agent/sessions/s1/files?dir=');
  assert.equal(
    workspaceListUrl('a b', 'out/report.md'),
    '/api/agent/sessions/a%20b/files?dir=out%2Freport.md'
  );
});

test('a download URL asks for an attachment and a preview does not', () => {
  assert.equal(
    workspaceFileUrl('s1', 'out/report.md'),
    '/api/agent/sessions/s1/files?path=out%2Freport.md'
  );
  assert.equal(
    workspaceFileUrl('s1', 'out/report.md', { download: true }),
    '/api/agent/sessions/s1/files?path=out%2Freport.md&download=1'
  );
});

test('sizes read the way a file browser shows them', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(WORKSPACE_PREVIEW_MAX_BYTES), '5.0 MB');
  assert.equal(formatBytes(WORKSPACE_DOWNLOAD_MAX_BYTES), '25 MB');
  assert.equal(formatBytes(-1), '');
});

test('the caps leave room to preview but bound the listing', () => {
  assert.ok(WORKSPACE_PREVIEW_MAX_BYTES < WORKSPACE_DOWNLOAD_MAX_BYTES);
  assert.ok(WORKSPACE_MAX_ENTRIES > 0 && WORKSPACE_MAX_ENTRIES <= 500);
});

test('a path parameter may name anything inside the workspace', () => {
  // Empty is the root (`?dir=`), `/` and `.` are the same place, and a space or a
  // non-Latin name is an ordinary filename. The Sandbox, not this check, is the boundary.
  const accepted = [
    '',
    '/',
    '.',
    'a/b',
    'a b',
    '笔记/报告.md',
    'x'.repeat(1024),
  ];
  for (const value of accepted) {
    assert.equal(workspacePathParam(value), value);
  }
});

test('a path parameter that cannot be a workspace path is refused', () => {
  const refused = [
    '..', // the segment the Sandbox used to catch on its own
    'a/../b',
    'a\\b', // a separator on a Windows host
    'a\0b', // NUL
    'a\tb', // a control character
    'x'.repeat(1025),
  ];
  for (const value of refused) {
    assert.equal(workspacePathParam(value), null, JSON.stringify(value));
  }
});

// ── The route's decisions ─────────────────────────────────────────────────────
//
// A fake Sandbox is the whole point: these tests assert what the route does before it
// touches a container, which is exactly where the ownership and quota rules live.

const encoder = new TextEncoder();

/**
 * A Sandbox double that records every call, so "did not touch it" is testable.
 *
 * The full contract, not just the six methods this route happens to use: the route is
 * typed against `SandboxRpc` so a method it calls that the object does not serve is a
 * compile error, and a double that cannot be passed as one would hide that.
 */
function sandboxDouble(overrides: Partial<SandboxRpc> = {}) {
  const touched: string[] = [];
  const sandbox: SandboxRpc = {
    exec: async () => ({
      exitCode: 0,
      stdout: '',
      stderr: '',
      status: 'ok',
    }),
    execStream: async () => new ReadableStream<Uint8Array>(),
    killCommand: async () => false,
    killAll: async () => 0,
    readFile: async () => ({
      body: encoder.encode('hi'),
      size: 2,
    }),
    stat: async () => ({ type: 'file', size: 2 }),
    readDirectory: async () => [{ name: 'a.txt', type: 'file' }],
    mkdir: async () => {},
    remove: async () => {},
    rename: async () => {},
    writeFile: async (path, content) => {
      touched.push(
        `write:${path}:${typeof content === 'string' ? content.length : content.byteLength}`
      );
    },
    syncUp: async () => ({ files: 0, bytes: 0, skipped: [] }),
    syncDown: async () => ({
      files: 0,
      bytes: 0,
      skipped: [],
      reason: 'no-manifest',
    }),
    workspaceBytes: async () => 0,
    removeBackup: async () => {},
    dispose: async () => {},
    ...overrides,
  };
  return { sandbox, touched };
}

/** One call to the route's decision layer, with everything irrelevant defaulted. */
function serve(overrides: Partial<WorkspaceRequestInput> = {}) {
  const { sandbox } = sandboxDouble();
  return serveWorkspaceRequest({
    method: 'GET',
    url: new URL('https://app.test/api/agent/sessions/7/files?dir='),
    body: null,
    headers: new Headers(),
    ownsConversation: async () => true,
    openSandbox: () => sandbox,
    quotaBytes: 1_000,
    ...overrides,
  });
}

test('a conversation the caller does not own is a 404 before the sandbox is opened', async () => {
  const { sandbox, touched } = sandboxDouble();
  let opened = 0;
  const response = await serve({
    ownsConversation: async () => false,
    openSandbox: () => {
      opened += 1;
      return sandbox;
    },
  });

  // 404, not 403: a different status for "unknown" and "someone else's" would confirm
  // that the id exists. The body is the same for both.
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    code: -1,
    message: 'Conversation not found',
    data: { reason: 'not_found' },
  });
  // Not even a container start, a backup read, or a directory listing.
  assert.equal(opened, 0);
  assert.deepEqual(touched, []);
});

test('an upload over the quota is a 413 and writes nothing, whatever Content-Length claims', async () => {
  const { sandbox, touched } = sandboxDouble({
    // 10 bytes left of a 1000-byte quota.
    workspaceBytes: async () => 990,
  });
  const body = encoder.encode('x'.repeat(64));

  const response = await serve({
    method: 'PUT',
    url: new URL('https://app.test/api/agent/sessions/7/files?path=big.bin'),
    // A lie: every proxy would forward 1, and the old code had no other count.
    headers: new Headers({ 'content-length': '1' }),
    body: new Response(body).body,
    openSandbox: () => sandbox,
  });

  assert.equal(response.status, 413);
  const json = (await response.json()) as {
    data: { reason: string; used: number; limit: number };
  };
  assert.equal(json.data.reason, 'workspace_full');
  assert.equal(json.data.used, 990);
  assert.equal(json.data.limit, 1_000);
  assert.deepEqual(touched, []);
});

test('an upload inside the quota writes exactly the bytes it counted', async () => {
  const { sandbox, touched } = sandboxDouble({
    workspaceBytes: async () => 100,
  });
  const body = encoder.encode('hello');

  const response = await serve({
    method: 'PUT',
    url: new URL('https://app.test/api/agent/sessions/7/files?path=notes.txt'),
    // No declared length at all: a chunked body still has to be counted.
    body: new Response(body).body,
    openSandbox: () => sandbox,
  });

  assert.equal(response.status, 200);
  const json = (await response.json()) as {
    data: { path: string; size: number; used: number };
  };
  assert.equal(json.data.path, 'notes.txt');
  assert.equal(json.data.size, 5);
  assert.equal(json.data.used, 105);
  assert.deepEqual(touched, ['write:notes.txt:5']);
});

test('a failed restore is a 500 carrying its reason, not an empty listing', async () => {
  let listed = false;
  const { sandbox } = sandboxDouble({
    syncDown: async () => ({
      files: 0,
      bytes: 0,
      skipped: [],
      reason: 'restore-list-failed',
    }),
    readDirectory: async () => {
      listed = true;
      return [];
    },
  });

  const response = await serve({ openSandbox: () => sandbox });

  assert.equal(response.status, 500);
  const json = (await response.json()) as {
    data: { reason: string; files: number };
  };
  assert.equal(json.data.reason, 'restore-list-failed');
  // The directory was never read: "0 files" cannot stand in for "could not read it".
  assert.equal(listed, false);
});

test('a file read also restores first, and a failure does not read as "not found"', async () => {
  let read = false;
  const { sandbox } = sandboxDouble({
    syncDown: async () => ({
      files: 0,
      bytes: 0,
      skipped: [],
      reason: 'restore-failed',
    }),
    readFile: async () => {
      read = true;
      return { body: encoder.encode('hi'), size: 2 };
    },
  });

  const response = await serve({
    url: new URL('https://app.test/api/agent/sessions/7/files?path=state.txt'),
    openSandbox: () => sandbox,
  });

  assert.equal(response.status, 500);
  assert.equal(
    ((await response.json()) as { data: { reason: string } }).data.reason,
    'restore-failed'
  );
  assert.equal(read, false);
});

test('the restore runs before the listing, so a cold container shows its files', async () => {
  let restored = false;
  const { sandbox } = sandboxDouble({
    syncDown: async () => {
      restored = true;
      return { files: 1, bytes: 3, skipped: [], reason: 'restored' };
    },
    readDirectory: async () =>
      restored ? [{ name: 'state.txt', type: 'file' }] : [],
  });

  const response = await serve({ openSandbox: () => sandbox });

  assert.equal(response.status, 200);
  const json = (await response.json()) as {
    data: { entries: Array<{ name: string }> };
  };
  assert.deepEqual(
    json.data.entries.map((entry) => entry.name),
    ['state.txt']
  );
});

test('the body count, not the declared length, is what the quota sees', async () => {
  // Under the cap: accepted, with the actual count.
  const ok = await readBodyAtMost(new Response(encoder.encode('abcd')).body, 4);
  assert.deepEqual(ok, { ok: true, bytes: encoder.encode('abcd') });

  // One byte over: refused, and it says how much actually arrived.
  const over = await readBodyAtMost(
    new Response(encoder.encode('abcde')).body,
    4
  );
  assert.equal(over.ok, false);
  if (!over.ok) {
    assert.equal(over.bytes, 5);
    assert.equal(over.maxBytes, 4);
  }
});

test('only a missing conversation is a 404; a broken object stays a 500', async () => {
  // The object is per-user, so "exists here" is "belongs to this user". The two
  // harness messages below are the foreign/unknown id; anything else is an outage and
  // must not be reported as "conversation not found".
  assert.equal(await conversationIn({ messages: async () => [] }, '7'), true);
  for (const message of ['Unknown pi session 7', 'Invalid pi session "abc"']) {
    assert.equal(
      await conversationIn(
        {
          messages: async () => {
            throw new Error(message);
          },
        },
        '7'
      ),
      false,
      message
    );
  }
  await assert.rejects(
    () =>
      conversationIn(
        {
          messages: async () => {
            throw new Error('Durable Object reset');
          },
        },
        '7'
      ),
    /Durable Object reset/
  );
});

test('the quota is a byte count with a sane default and an override', () => {
  assert.equal(workspaceQuotaBytes(undefined), WORKSPACE_TOTAL_MAX_BYTES);
  assert.equal(workspaceQuotaBytes(''), WORKSPACE_TOTAL_MAX_BYTES);
  assert.equal(workspaceQuotaBytes('not a number'), WORKSPACE_TOTAL_MAX_BYTES);
  assert.equal(workspaceQuotaBytes('0'), WORKSPACE_TOTAL_MAX_BYTES);
  assert.equal(workspaceQuotaBytes('1048576'), 1024 * 1024);
  assert.ok(WORKSPACE_TOTAL_MAX_BYTES >= WORKSPACE_DOWNLOAD_MAX_BYTES);
});
