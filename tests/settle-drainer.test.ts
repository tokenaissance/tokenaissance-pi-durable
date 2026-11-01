// The settle drainer's queue discipline.
//
// A settlement used to be queued before it was posted, so every success paid an
// alarm wake it never used and a stale job outlived the delivery that landed. These
// tests pin the order — flush first, cancel on success, queue exactly one retry when
// the flush fails — and pin the property that makes the reordering safe: the durable
// intent, not an in-memory job, is what lets a crash before the flush be retried.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LifecycleJobContext } from 'agents/lifecycle';

import { SettleDrainer } from '@/core/agent-runtime/settle-drainer';
import type { SettleResult } from '@/modules/agent/ports/settle';

interface PushedJob {
  id?: string;
  fn: string;
  time: number;
  payload?: unknown;
}

/**
 * The drainer with the host's Lifecycle services replaced by recorders.
 *
 * `lifecycle` is a protected getter on the real capability; an own property shadows
 * it, which is how the drainer runs without booting a Durable Object. The flush and
 * every queue mutation append to one timeline, so the assertions read the order.
 */
function harness(options: {
  flush: (operationId: string) => Promise<SettleResult>;
  list?: () => Promise<string[]>;
}) {
  const timeline: string[] = [];
  const pushed: PushedJob[] = [];
  const cancelled: string[] = [];
  const state = new Map<string, unknown>();

  const drainer = new SettleDrainer({
    flush: async (operationId) => {
      timeline.push(`flush:${operationId}`);
      return options.flush(operationId);
    },
    list: options.list ?? (async () => []),
    drop: async () => {},
  });

  Object.defineProperty(drainer, 'lifecycle', {
    value: {
      storage: {
        get: async (key: string) => state.get(key),
        put: async (key: string, value: unknown) => {
          state.set(key, value);
        },
        delete: async (key: string) => state.delete(key),
      },
      jobs: {
        push: async (job: PushedJob) => {
          timeline.push(`enqueue:${job.id}`);
          pushed.push(job);
          return job;
        },
        cancel: async (id: string) => {
          cancelled.push(id);
          return true;
        },
      },
    },
  });

  return { drainer, timeline, pushed, cancelled, state };
}

const refused = (retryable = true): SettleResult => ({
  ok: false,
  retryable,
  reason: 'http 503',
});

test('a settlement that lands flushes first and queues nothing', async () => {
  const { drainer, timeline, pushed, cancelled } = harness({
    flush: async () => ({ ok: true }),
  });

  await drainer.settle('op-1');

  // Flush before anything is queued — and on success, nothing is queued at all.
  // The old order (enqueue → flush) left a due job behind on every success.
  assert.deepEqual(timeline, ['flush:op-1']);
  assert.deepEqual(pushed, []);
  // A retry that startup recovery queued for the same intent must not survive the
  // delivery that already landed.
  assert.deepEqual(cancelled, ['settle:op-1']);
});

test('a failed flush queues exactly one retry, after the flush', async () => {
  const { drainer, timeline, pushed, cancelled } = harness({
    flush: async () => refused(),
  });

  await drainer.settle('op-2');

  assert.deepEqual(timeline, ['flush:op-2', 'enqueue:settle:op-2']);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].id, 'settle:op-2');
  assert.deepEqual(pushed[0].payload, { operationId: 'op-2' });
  assert.deepEqual(cancelled, []);
});

test('a crash before the flush is retried from the durable intent', async () => {
  // The object died between writing `settle-intent:<op>` and posting it: no job was
  // queued, only the intent on disk. That is what the alarm's startup pass lists.
  const { drainer, timeline, pushed, state } = harness({
    flush: async () => ({ ok: true }),
    list: async () => ['op-3'],
  });

  await drainer.onStart();

  assert.deepEqual(
    pushed.map((job) => job.id),
    ['settle:op-3']
  );
  const retry = state.get('settle-retry:op-3') as { attempts: number };
  assert.equal(retry.attempts, 0);

  // The queued job is the retry: it posts the intent and leaves nothing behind.
  const outcome = await drainer.onJob({
    job: { fn: 'flush', payload: { operationId: 'op-3' } },
  } as unknown as LifecycleJobContext);

  assert.deepEqual(timeline, ['enqueue:settle:op-3', 'flush:op-3']);
  assert.equal(outcome, undefined);
  assert.equal(state.has('settle-retry:op-3'), false);
});
