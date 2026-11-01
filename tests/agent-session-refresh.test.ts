// The session list is not the transcript. A healthy run ends with `run_end`
// and leaves the SSE socket open, so the transport's `end` frame never arrives;
// the list has to be refreshed by the frame that ends the run. These tests drive
// the same write path `useAgentStream` uses, with a QueryClient that records
// every invalidation.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QueryClient, type QueryKey } from '@tanstack/react-query';

import type { StreamFrame } from '@/modules/agent/domain';
import { agentKeys } from '@/hooks/agent-keys';
import {
  applyStreamFrame,
  refreshAgentSessions,
} from '@/hooks/agent-stream-cache';
import { submitPromptMutationOptions } from '@/hooks/use-agent-mutations';

const SESSION = 'session-1';

/** A QueryClient that records the keys it was asked to invalidate. */
class CountingQueryClient extends QueryClient {
  readonly invalidations: QueryKey[] = [];

  override invalidateQueries(
    ...args: Parameters<QueryClient['invalidateQueries']>
  ): ReturnType<QueryClient['invalidateQueries']> {
    const [filters] = args;
    if (filters?.queryKey) this.invalidations.push(filters.queryKey);
    return super.invalidateQueries(...args);
  }
}

const runStart: StreamFrame = {
  kind: 'batch',
  data: [{ type: 'run_start', payload: {} }],
};

const token: StreamFrame = {
  kind: 'batch',
  data: [
    {
      type: 'message_update',
      payload: {
        changes: [{ type: 'text_delta', delta: 'There are two files.' }],
      },
    },
  ],
};

const runEnd: StreamFrame = {
  kind: 'batch',
  data: [{ type: 'run_end', payload: {} }],
};

/** The mutation callback a successful submit fires in the browser. */
function acceptPrompt(client: CountingQueryClient) {
  const options = submitPromptMutationOptions(client);
  assert.ok(options.onSuccess, 'the submit must refresh the list on success');
  options.onSuccess(
    { accepted: true, operationId: 'op-1' },
    { sessionId: SESSION, text: 'Count the files.' },
    undefined,
    undefined as never
  );
}

test('a healthy run refreshes at submit and at run_end, never per token', () => {
  const client = new CountingQueryClient();

  // submit → accepted: the row has a title and new activity right away.
  acceptPrompt(client);
  assert.equal(client.invalidations.length, 1);
  assert.deepEqual(client.invalidations[0], agentKeys.sessions());
  const afterSubmit = client.invalidations.length;

  // running → run_start is not a list change.
  applyStreamFrame(client, SESSION, runStart);
  assert.equal(client.invalidations.length, 1);

  // Token frames update the transcript only. Refreshing here would refetch the
  // list on every token — the failure mode this policy exists to avoid.
  for (let index = 0; index < 3; index += 1) {
    applyStreamFrame(client, SESSION, token);
    assert.equal(
      client.invalidations.length,
      1,
      'a token frame must not refresh the session list'
    );
  }

  // run_end → exactly one refresh, even though the socket stays open.
  applyStreamFrame(client, SESSION, runEnd);
  assert.equal(client.invalidations.length, 2);
  assert.deepEqual(client.invalidations[1], agentKeys.sessions());
  assert.equal(
    client.getQueryData<{ running: boolean }>(agentKeys.messages(SESSION))
      ?.running,
    false
  );

  // The run's own transition accounts for exactly one more refresh, no matter
  // how many token frames the run produced.
  assert.equal(client.invalidations.length - afterSubmit, 1);
});

for (const reason of ['stop', 'error'] as const) {
  test(`a run ended by a terminal "${reason}" refreshes exactly once`, () => {
    const client = new CountingQueryClient();
    refreshAgentSessions(client); // the submit that started the run
    applyStreamFrame(client, SESSION, runStart);
    const beforeEnd = client.invalidations.length;

    applyStreamFrame(client, SESSION, { kind: 'end', reason });
    assert.equal(client.invalidations.length, beforeEnd + 1);
    assert.deepEqual(client.invalidations[beforeEnd], agentKeys.sessions());

    // The transport may append a fabricated error after the host's own reason;
    // the first end wins, and the duplicate must not refetch again.
    applyStreamFrame(client, SESSION, {
      kind: 'end',
      reason: reason === 'stop' ? 'error' : 'stop',
    });
    assert.equal(client.invalidations.length, beforeEnd + 1);
  });
}

test('a reconnect waits for the snapshot that reports the run gone', () => {
  const client = new CountingQueryClient();
  applyStreamFrame(client, SESSION, runStart);

  // rotate/lag/host_lost/retired all mean "read a fresh snapshot", not "the run
  // ended": the reconnect must not refresh (or the list would refetch per drop).
  applyStreamFrame(client, SESSION, { kind: 'end', reason: 'rotate' });
  assert.equal(client.invalidations.length, 0);
  applyStreamFrame(client, SESSION, { kind: 'end', reason: 'host_lost' });
  assert.equal(client.invalidations.length, 0);

  // The run finished while the stream was away. The snapshot is the transition.
  applyStreamFrame(client, SESSION, {
    kind: 'snapshot',
    data: { entries: [] },
  });
  assert.equal(client.invalidations.length, 1);
  assert.deepEqual(client.invalidations[0], agentKeys.sessions());
});
