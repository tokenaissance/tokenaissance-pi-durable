// The persisted operationId is what stops a reload-then-retry from starting a
// second run, so the reuse policy is tested directly. Storage is injected: this
// runs under `node --test` with no DOM.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  beginSubmission,
  browserOperationStorage,
  forgetSubmission,
  OPERATION_REUSE_MS,
  operationStorageKey,
  recallSubmission,
  type OperationStorage,
} from '@/lib/agent-operation';

class MemoryStorage implements OperationStorage {
  readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

/** A mint that never returns the same id twice, and records how often it ran. */
function counter() {
  let n = 0;
  return { mint: () => `op-${++n}`, calls: () => n };
}

test('the first submit mints and stores one key', () => {
  const storage = new MemoryStorage();
  const ids = counter();

  const first = beginSubmission({
    storage,
    sessionId: 's1',
    text: 'Count the files.',
    mint: ids.mint,
    now: 1_000,
  });

  assert.deepEqual(first, { operationId: 'op-1', reused: false });
  assert.equal(ids.calls(), 1);
  assert.deepEqual(
    JSON.parse(storage.getItem(operationStorageKey('s1')) ?? 'null'),
    { operationId: 'op-1', text: 'Count the files.', at: 1_000 }
  );
});

test('a retry of the same prompt reuses the key instead of minting', () => {
  const storage = new MemoryStorage();
  const ids = counter();
  const submit = (now: number) =>
    beginSubmission({
      storage,
      sessionId: 's1',
      text: 'Count the files.',
      mint: ids.mint,
      now,
    });

  const first = submit(1_000);
  const retry = submit(1_500);
  // The reload path reads through the same function, so this is also the
  // "page remounted and the reader pressed Send again" case.
  assert.deepEqual(retry, { operationId: first.operationId, reused: true });
  assert.equal(ids.calls(), 1);
});

test('a different prompt mints a new key and replaces the old one', () => {
  const storage = new MemoryStorage();
  const ids = counter();

  beginSubmission({
    storage,
    sessionId: 's1',
    text: 'First.',
    mint: ids.mint,
    now: 1_000,
  });
  const second = beginSubmission({
    storage,
    sessionId: 's1',
    text: 'Second.',
    mint: ids.mint,
    now: 2_000,
  });

  assert.equal(second.operationId, 'op-2');
  assert.equal(recallSubmission(storage, 's1', 'First.', 2_000), null);
  assert.equal(recallSubmission(storage, 's1', 'Second.', 2_000), 'op-2');
});

test('keys are scoped per conversation', () => {
  const storage = new MemoryStorage();
  const ids = counter();

  const a = beginSubmission({
    storage,
    sessionId: 'a',
    text: 'Same prompt.',
    mint: ids.mint,
    now: 1_000,
  });
  const b = beginSubmission({
    storage,
    sessionId: 'b',
    text: 'Same prompt.',
    mint: ids.mint,
    now: 1_000,
  });

  assert.notEqual(a.operationId, b.operationId);
  assert.equal(
    recallSubmission(storage, 'a', 'Same prompt.', 1_000),
    a.operationId
  );
  assert.equal(
    recallSubmission(storage, 'b', 'Same prompt.', 1_000),
    b.operationId
  );
});

test('a key older than the reuse window is not a retry key', () => {
  const storage = new MemoryStorage();
  const ids = counter();
  beginSubmission({
    storage,
    sessionId: 's1',
    text: 'Count the files.',
    mint: ids.mint,
    now: 1_000,
  });

  const stillFresh = recallSubmission(
    storage,
    's1',
    'Count the files.',
    1_000 + OPERATION_REUSE_MS
  );
  assert.equal(stillFresh, 'op-1');

  const expired = recallSubmission(
    storage,
    's1',
    'Count the files.',
    1_000 + OPERATION_REUSE_MS + 1
  );
  assert.equal(expired, null);

  // And the next submit is a new request, which is what "continue" needs.
  const next = beginSubmission({
    storage,
    sessionId: 's1',
    text: 'Count the files.',
    mint: ids.mint,
    now: 1_000 + OPERATION_REUSE_MS + 1,
  });
  assert.deepEqual(next, { operationId: 'op-2', reused: false });
});

test('a backwards clock does not revive an expired key', () => {
  const storage = new MemoryStorage();
  const ids = counter();
  beginSubmission({
    storage,
    sessionId: 's1',
    text: 'Count the files.',
    mint: ids.mint,
    now: 10_000,
  });

  assert.equal(
    recallSubmission(storage, 's1', 'Count the files.', 5_000),
    null
  );
});

test('forget removes the key, but only when it still belongs to that submit', () => {
  const storage = new MemoryStorage();
  const ids = counter();
  const first = beginSubmission({
    storage,
    sessionId: 's1',
    text: 'First.',
    mint: ids.mint,
    now: 1_000,
  });
  const second = beginSubmission({
    storage,
    sessionId: 's1',
    text: 'Second.',
    mint: ids.mint,
    now: 2_000,
  });

  // A late "run ended" for the first prompt must not erase the second key.
  forgetSubmission(storage, 's1', first.operationId);
  assert.equal(
    recallSubmission(storage, 's1', 'Second.', 2_000),
    second.operationId
  );

  forgetSubmission(storage, 's1', second.operationId);
  assert.equal(storage.getItem(operationStorageKey('s1')), null);

  // Without an id, the key goes unconditionally (the page's run-ended path).
  beginSubmission({
    storage,
    sessionId: 's1',
    text: 'Third.',
    mint: ids.mint,
    now: 3_000,
  });
  forgetSubmission(storage, 's1');
  assert.equal(storage.getItem(operationStorageKey('s1')), null);
});

test('a malformed stored value is ignored rather than thrown', () => {
  const storage = new MemoryStorage();
  const ids = counter();
  storage.setItem(operationStorageKey('s1'), '{not json');

  assert.equal(
    recallSubmission(storage, 's1', 'Count the files.', 1_000),
    null
  );
  const submitted = beginSubmission({
    storage,
    sessionId: 's1',
    text: 'Count the files.',
    mint: ids.mint,
    now: 1_000,
  });
  assert.deepEqual(submitted, { operationId: 'op-1', reused: false });
});

test('browserOperationStorage is null without a browser', () => {
  // The route renders on the server too; the submit path must not assume
  // sessionStorage exists.
  assert.equal(browserOperationStorage(), null);
});
