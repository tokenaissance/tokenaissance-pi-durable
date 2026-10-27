// `read` must not hand a PNG to a model as a wall of U+FFFD.
//
// The tool that decides is pi's; what this file tests is the judgement the host
// makes on its behalf — "this cannot be text" — and that the text read path refuses
// with a message naming the file, rather than decoding it.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  looksBinary,
  TEXT_SNIFF_BYTES,
} from '@/core/agent-runtime/binary-sniff';
import { ContainerExecutionEnv } from '@/core/agent-runtime/sandbox-env';

const bytes = (...values: number[]) => new Uint8Array(values);
const utf8 = (text: string) => new TextEncoder().encode(text);

test('plain text is not binary', () => {
  assert.equal(looksBinary(utf8('hello\nworld\n')), false);
  assert.equal(looksBinary(utf8('中文也可以，标点也一样。\n')), false);
  assert.equal(looksBinary(new Uint8Array()), false);
});

test('a NUL byte means binary', () => {
  // A zip header carries one immediately.
  assert.equal(looksBinary(bytes(0x50, 0x4b, 0x03, 0x04, 0x00, 0x00)), true);
});

test('a PNG header is binary even though it has no NUL', () => {
  // 0x89 is a continuation byte with nothing to continue, so the invalid-UTF-8
  // rule catches what the NUL rule cannot.
  assert.equal(
    looksBinary(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)),
    true
  );
});

test('invalid UTF-8 means binary', () => {
  assert.equal(looksBinary(bytes(0xff, 0xfe, 0x41)), true);
});

test('a character split by the sniff boundary is not binary', () => {
  // Fill to one byte short of the limit with ASCII, then start a 3-byte character
  // that the cutoff slices in half. A naive strict decode calls that binary.
  const text = 'a'.repeat(TEXT_SNIFF_BYTES - 1) + '中' + 'rest';
  assert.equal(looksBinary(utf8(text)), false);
});

test('readTextFile refuses binary with a message that names the file', async () => {
  const png = bytes(0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02);
  const sandbox = {
    readFile: async () => ({ body: png, size: png.byteLength }),
    ensureWorkspace: async () => '/workspace',
  } as unknown as ConstructorParameters<typeof ContainerExecutionEnv>[0];

  const env = new ContainerExecutionEnv(sandbox, 'session', 'sandbox:test');
  const result = await env.readTextFile('deck.png', undefined);

  assert.equal(result.ok, false);
  assert.match(String(result.error?.message), /binary file \(7 bytes\)/);
  assert.match(String(result.error?.message), /read_image/);
  assert.equal(result.error?.code, 'invalid');
});

test('readTextFile still returns text unchanged', async () => {
  const body = utf8('line one\nline two\n');
  const sandbox = {
    readFile: async () => ({ body, size: body.byteLength }),
    ensureWorkspace: async () => '/workspace',
  } as unknown as ConstructorParameters<typeof ContainerExecutionEnv>[0];

  const env = new ContainerExecutionEnv(sandbox, 'session', 'sandbox:test');
  const result = await env.readTextFile('notes.txt', undefined);

  assert.equal(result.ok, true);
  assert.equal(result.value, 'line one\nline two\n');
});

test('the path `read` actually takes refuses binary (scanLines)', async () => {
  // pi opens a binary reader and, for anything that is not an image, scans lines
  // through `scanLines` — it never calls `readTextFile`. This is the assertion that
  // matters for what a model sees.
  const zip = bytes(0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x11, 0x22);
  const sandbox = {
    readFile: async () => ({ body: zip, size: zip.byteLength }),
    stat: async () => ({ type: 'file', size: zip.byteLength }),
    ensureWorkspace: async () => '/workspace',
  } as unknown as ConstructorParameters<typeof ContainerExecutionEnv>[0];

  const env = new ContainerExecutionEnv(sandbox, 'session', 'sandbox:test');
  const opened = await env.openBinaryReader(
    'bundle.zip',
    undefined,
    {} as never
  );
  if (!opened.ok) throw new Error(`expected a reader: ${opened.error.message}`);

  const scanned = await opened.value.scanLines({ startLine: 0 }, {} as never);
  assert.equal(scanned.ok, false);
  if (scanned.ok) return;
  assert.equal(scanned.error.code, 'invalid');
  assert.match(String(scanned.error.message), /binary file \(8 bytes\)/);
});

test('a text file still scans normally', async () => {
  const body = utf8('one\ntwo\nthree\n');
  const sandbox = {
    readFile: async () => ({ body, size: body.byteLength }),
    stat: async () => ({ type: 'file', size: body.byteLength }),
    ensureWorkspace: async () => '/workspace',
  } as unknown as ConstructorParameters<typeof ContainerExecutionEnv>[0];

  const env = new ContainerExecutionEnv(sandbox, 'session', 'sandbox:test');
  const opened = await env.openBinaryReader(
    'notes.txt',
    undefined,
    {} as never
  );
  if (!opened.ok) throw new Error(`expected a reader: ${opened.error.message}`);

  const scanned = await opened.value.scanLines({ startLine: 0 }, {} as never);
  assert.equal(scanned.ok, true);
  if (!scanned.ok) return;
  assert.equal(scanned.value.newlines, 3);
});
