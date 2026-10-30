// The rules the workspace browser and its API route share.
//
// Two things are pinned here. The caps, because the panel refuses a download the route
// would also refuse — one number, not two that drift. And the preview allow-list,
// because it is a security boundary: a file served inline renders on this origin, and
// an SVG can carry script, so it must never be in the inline set.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  formatBytes,
  isWorkspacePreviewImage,
  WORKSPACE_DOWNLOAD_MAX_BYTES,
  WORKSPACE_MAX_ENTRIES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  WORKSPACE_PREVIEW_TYPES,
  workspaceExtension,
  workspaceFileUrl,
  workspaceListUrl,
} from '@/lib/workspace-files';

// The validator lives with the route it guards; importing it is what keeps this suite
// about the rule instead of a copy of it.
import { workspacePathParam } from '../src/routes/api/agent/sessions/$id/files';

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
