// The order of a removal, and what happens when a step fails.
//
// This is the regression that mattered: `removeBackup` was dropped by an edit, a removed
// conversation's files stayed in R2, and nothing failed — deleting a prefix is not on any
// happy path. These tests run the exact steps `AgentSession.remove` runs.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { performRemoval, removalRefusal } from '@/core/agent-runtime/removal';

function recorder(failOn: 'removeBackup' | 'dispose' | null = null) {
  const calls: string[] = [];
  const failures: string[] = [];
  return {
    calls,
    failures,
    log: (event: string) => failures.push(event),
    steps: {
      markDeleted: async () => {
        calls.push('markDeleted');
      },
      removeBackup: async () => {
        calls.push('removeBackup');
        if (failOn === 'removeBackup') throw new Error('r2 down');
      },
      dispose: async () => {
        calls.push('dispose');
        if (failOn === 'dispose') throw new Error('container gone');
      },
    },
  };
}

test('removal deletes the backup before it disposes the sandbox', async () => {
  const r = recorder();
  await performRemoval('7', r.steps, r.log);
  // Order is the point: disposing first leaves the prefix behind for a later restore.
  assert.deepEqual(r.calls, ['markDeleted', 'removeBackup', 'dispose']);
  assert.deepEqual(r.failures, []);
});

test('a failing backup is reported and the removal still finishes', async () => {
  const r = recorder('removeBackup');
  await performRemoval('7', r.steps, r.log);
  assert.deepEqual(r.calls, ['markDeleted', 'removeBackup', 'dispose']);
  assert.deepEqual(r.failures, ['session.backup_remove_failed']);
});

test('a failing dispose is reported and does not fail the removal', async () => {
  const r = recorder('dispose');
  await performRemoval('7', r.steps, r.log);
  assert.deepEqual(r.failures, ['session.sandbox_dispose_failed']);
});

test('a busy conversation is never touched', () => {
  const sessions = [
    { id: '1', busy: true },
    { id: '2', busy: false },
    { id: '3' },
  ];
  assert.equal(removalRefusal(sessions, '1'), 'busy');
  assert.equal(removalRefusal(sessions, '2'), null);
  assert.equal(removalRefusal(sessions, '3'), null);
  assert.equal(removalRefusal(sessions, 'missing'), null);
});
