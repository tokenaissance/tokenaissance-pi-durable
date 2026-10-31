// Pure tests for the stream contract: the reconnect policy, the snapshot
// projection, and what a terminal end leaves in the cached view.
//
// `toSnapshotFrame` is the one place the host snapshot becomes a frame, so this
// fixture is also the check that the Durable Object can pass its own object
// without the domain importing an SDK type.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SnapshotEvent } from '@earendil-works/pi-durable';

import {
  applyFrame,
  emptyView,
  nextBackoff,
  shouldReconnect,
  toSnapshotFrame,
  type SnapshotSource,
} from '@/modules/agent/domain/frames';
import type {
  StreamEndReason,
  StreamFrame,
} from '@/modules/agent/domain/session';

/**
 * The end-reason contract in one table.
 *
 * `reconnect: true` means the transport policy says "open a fresh snapshot",
 * so the reducer must leave the view untouched (the run may still be live on the
 * host). A terminal reason must set the message and release the composer, or
 * Stop survives an answer that has already finished.
 */
const END_REASONS: Array<{
  reason: StreamEndReason;
  reconnect: boolean;
  error?: string;
}> = [
  { reason: 'stop', reconnect: false, error: 'The stream stopped.' },
  {
    reason: 'session_closed',
    reconnect: false,
    error: 'This conversation is closed.',
  },
  {
    reason: 'error',
    reconnect: false,
    error: 'The stream ended unexpectedly.',
  },
  { reason: 'timeout', reconnect: false, error: 'The stream timed out.' },
  { reason: 'rotate', reconnect: true },
  { reason: 'lag', reconnect: true },
  // The route's own "the pipe died" reason (eviction/deploy), and the host's
  // "this incarnation is gone" reason: both recover by reconnecting.
  { reason: 'host_lost', reconnect: true },
  { reason: 'retired', reconnect: true },
];

/** Every member, so adding a reason without a table row fails this test. */
const EVERY_REASON: Record<StreamEndReason, true> = {
  stop: true,
  session_closed: true,
  retired: true,
  error: true,
  rotate: true,
  lag: true,
  host_lost: true,
  timeout: true,
};

test('the end-reason table covers every reason', () => {
  assert.deepEqual(
    [...new Set(END_REASONS.map((row) => row.reason))].sort(),
    Object.keys(EVERY_REASON).sort()
  );
});

test('end reasons: reconnect or release the composer, per the table', () => {
  const running = {
    ...emptyView,
    running: true,
    live: 'half an answer',
    liveThinking: 'still thinking',
  };

  for (const row of END_REASONS) {
    assert.equal(shouldReconnect(row.reason), row.reconnect, row.reason);

    const ended = applyFrame(running, { kind: 'end', reason: row.reason });
    if (row.reconnect) {
      // Policy, not failure: the page keeps the run and its partial output
      // while the transport reconnects into a snapshot.
      assert.deepEqual(ended, running, row.reason);
      assert.equal(ended.streamError, undefined, row.reason);
    } else {
      assert.equal(ended.streamError, row.error, row.reason);
      assert.equal(ended.running, false, row.reason);
      // The partial stays readable under the error banner.
      assert.equal(ended.live, 'half an answer', row.reason);
    }
  }
});

test('backoff doubles from 500ms and is capped at 8s', () => {
  assert.equal(nextBackoff(0), 500);
  assert.equal(nextBackoff(1), 1_000);
  assert.equal(nextBackoff(2), 2_000);
  assert.equal(nextBackoff(3), 4_000);
  assert.equal(nextBackoff(4), 8_000);
  assert.equal(nextBackoff(5), 8_000);
  assert.equal(nextBackoff(100), 8_000);
});

const snapshot = {
  entries: [
    {
      kind: 'pi.user',
      model: [
        {
          role: 'user',
          content: 'Count the files.',
          timestamp: 1_700_000_000_000,
        },
      ],
    },
    {
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'There are two.' }],
          timestamp: 1_700_000_001_000,
        },
      ],
    },
  ],
  run: { inputs: [7] },
  generation: {
    attempt: 2,
    message: {
      content: [
        { type: 'thinking', thinking: 'List the directory first.' },
        { type: 'text', text: 'Let me count' },
      ],
    },
    retry: { at: 1_700_000_002_000, error: 'rate limited' },
    deferred: { pollAt: 1_700_000_003_000 },
  },
  tools: [
    {
      callId: 'call-1',
      name: 'bash',
      taskId: 11,
      status: 'running',
      output: 'a.txt\nb.txt\n',
      droppedBytes: 0,
      droppedLines: 0,
      details: { files: 2 },
      diagnostics: [{ severity: 'info', message: 'listed' }],
    },
  ],
  compactions: [
    {
      taskId: 12,
      reason: 'threshold',
      blocking: true,
      attempt: 1,
      retry: { at: 1_700_000_004_000, error: 'busy' },
    },
  ],
  inbox: [
    { id: 13, mode: 'followUp' },
    { id: 14, mode: 'write' },
  ],
  agent: {
    model: { provider: 'deepseek', modelId: 'deepseek-chat' },
    thinkingLevel: 'medium',
    tools: ['bash', 'read'],
    cwd: '/workspace',
  },
  usage: {
    models: {
      'deepseek/deepseek-chat': {
        input: 10,
        output: 5,
        totalTokens: 15,
        cost: { total: 0.001 },
      },
    },
    tools: { bash: { input: 0, output: 0, totalTokens: 0 } },
  },
} satisfies SnapshotSource;

test('a snapshot keeps every part a reconnect cannot rebuild', () => {
  const frame = toSnapshotFrame(snapshot);
  assert.equal(frame.kind, 'snapshot');
  if (frame.kind !== 'snapshot') return;

  assert.equal(frame.data.entries.length, 2);
  assert.equal(frame.data.entries[0].kind, 'user');
  assert.equal(frame.data.entries[1].kind, 'assistant');
  assert.deepEqual(frame.data.run, { inputs: ['7'] });

  // The partial and its reasoning are projected from `generation.message`.
  assert.equal(frame.data.generation?.attempt, 2);
  assert.equal(frame.data.generation?.partial, 'Let me count');
  assert.equal(frame.data.generation?.thinking, 'List the directory first.');
  assert.deepEqual(frame.data.generation?.retry, snapshot.generation.retry);
  assert.deepEqual(
    frame.data.generation?.deferred,
    snapshot.generation.deferred
  );

  assert.deepEqual(frame.data.tools, snapshot.tools);
  assert.deepEqual(frame.data.compactions, snapshot.compactions);
  assert.deepEqual(frame.data.inbox, snapshot.inbox);
  assert.deepEqual(frame.data.agent, snapshot.agent);
  assert.deepEqual(frame.data.usage, {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    costUsd: 0.001,
  });
});

test('the view seeds live text, reasoning and tool slots from a snapshot', () => {
  const frame = toSnapshotFrame(snapshot);
  const view = applyFrame(emptyView, frame);

  assert.equal(view.live, 'Let me count');
  assert.equal(view.liveThinking, 'List the directory first.');
  assert.equal(view.running, true);
  assert.deepEqual(view.tools, snapshot.tools);
  assert.deepEqual(view.retry, snapshot.generation.retry);
  assert.deepEqual(view.deferred, snapshot.generation.deferred);
});

test('a terminal end records why, releases the composer, and the first reason wins', () => {
  const running = { ...emptyView, running: true };

  const ended = applyFrame(running, { kind: 'end', reason: 'error' });
  assert.equal(ended.streamError, 'The stream ended unexpectedly.');
  // A terminal end means this page can no longer watch the run: Stop must go.
  assert.equal(ended.running, false);

  // A fabricated `error` after the host's own end must not overwrite it.
  const afterStop = applyFrame(ended, { kind: 'end', reason: 'stop' });
  assert.equal(afterStop.streamError, ended.streamError);
  assert.equal(afterStop.running, false);

  // A reconnect reason is policy, not failure: the run stays live.
  const rotated = applyFrame(running, { kind: 'end', reason: 'host_lost' });
  assert.equal(rotated.streamError, undefined);
  assert.equal(rotated.running, true);

  // A fresh snapshot is a fresh view.
  const reconnected = applyFrame(ended, toSnapshotFrame(snapshot));
  assert.equal(reconnected.streamError, undefined);
  assert.equal(reconnected.running, true);
});

test('the SDK snapshot type fits toSnapshotFrame without an SDK type in the domain', () => {
  // Compile-time proof for the Durable Object's one-line push swap. The
  // structural `SnapshotSource` must accept pi-durable's own SnapshotEvent.
  const acceptsHostSnapshot: (snapshot: SnapshotEvent) => StreamFrame =
    toSnapshotFrame;
  assert.equal(typeof acceptsHostSnapshot, 'function');
});
