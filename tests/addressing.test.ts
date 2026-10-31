// A conversation is named by its user *and* its id.
//
// pi numbers conversations per user store, and a Durable Object namespace is
// global, so naming a Sandbox `"7"` named every user's seventh conversation at
// once. Measured on dev before this fix: eleven accounts shared one workspace.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { sandboxName, workspaceName } from '@/core/agent-runtime/addressing';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

test('the workspace is user-namespaced under its own prefix', () => {
  assert.equal(workspaceName(ALICE, '7'), `ws:${ALICE}:7`);
  assert.notEqual(workspaceName(ALICE, '7'), workspaceName(BOB, '7'));
  // The Sandbox and the workspace are different namespaces for the same pair.
  assert.notEqual(workspaceName(ALICE, '7'), sandboxName(ALICE, '7'));
});

test('a workspace with an empty user or conversation is refused', () => {
  assert.throws(() => workspaceName('', '7'));
  assert.throws(() => workspaceName(ALICE, ''));
});

test('two users with the same conversation id get different sandboxes', () => {
  assert.notEqual(sandboxName(ALICE, '7'), sandboxName(BOB, '7'));
});

test('the same user and conversation is stable', () => {
  assert.equal(sandboxName(ALICE, '7'), sandboxName(ALICE, '7'));
});

test('the bare conversation id is never the name', () => {
  // The regression itself: `getByName("7")` was the shared container.
  assert.notEqual(sandboxName(ALICE, '7'), '7');
  assert.ok(sandboxName(ALICE, '7').startsWith(ALICE));
});

test('an empty user or conversation is refused, not coerced', () => {
  assert.throws(() => sandboxName('', '7'));
  assert.throws(() => sandboxName(ALICE, ''));
});

test('no call site addresses a Sandbox by the request id alone', () => {
  // A guard, not a proof: the two places that resolve a Sandbox must route the id
  // through `sandboxName`, and this fails if someone reintroduces the bare form.
  const sources = [
    'src/core/agent-runtime/agent-session.ts',
    'src/routes/api/agent/sessions/$id/files.ts',
  ];
  for (const file of sources) {
    const text = readFileSync(file, 'utf8');
    assert.match(text, /sandboxName\(/, `${file} must namespace the id`);
    assert.doesNotMatch(
      text,
      /getByName\(\s*(sessionId|params\.id|input\.sessionId)/,
      `${file} addresses a Sandbox by the bare conversation id`
    );
  }
});
