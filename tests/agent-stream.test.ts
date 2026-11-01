// What the relay does with a refusal, and what the page shows afterwards.
//
// The defects this covers: every non-2xx answer was retried eight times (~35 s)
// and then reported as a generic `error`; and `useAgentView` dropped the error,
// so a foreign conversation id rendered as an empty conversation with a live
// composer. The transport and the view fold are tested here as plain functions —
// no renderer, no network.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  applyFrame,
  applyStreamFailure,
  classifyStreamRefusal,
  conversationMissing,
  emptyView,
  showsEmptyConversation,
  streamFailure,
  streamFailureFromError,
  type StreamFailure,
  type StreamFrame,
} from '@/modules/agent/domain';
import { ApiError } from '@/lib/api-client';
import {
  MAX_STREAM_ATTEMPTS,
  openAgentStream,
} from '@/hooks/agent-stream-client';

const NOT_FOUND_BODY = {
  code: -1,
  message: 'Conversation not found',
  data: { reason: 'not_found' },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Harness {
  requests: string[];
  frames: StreamFrame[];
  failures: StreamFailure[];
  timers: Array<() => void>;
  stop: () => void;
}

/**
 * The relay with the network and the clock replaced.
 *
 * The clock matters: `setTimeout` only records the retry, so the test fires it
 * deliberately instead of waiting out the backoff.
 */
function harness(
  respond: (url: string) => Promise<Response>,
  maxAttempts = MAX_STREAM_ATTEMPTS
): Harness {
  const requests: string[] = [];
  const frames: StreamFrame[] = [];
  const failures: StreamFailure[] = [];
  const timers: Array<() => void> = [];
  const stream = openAgentStream({
    sessionId: '7',
    fetch: async (url) => {
      requests.push(url);
      return respond(url);
    },
    setTimeout: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout: () => {},
    maxAttempts,
    onFrame: (frame) => frames.push(frame),
    onFailure: (failure) => failures.push(failure),
  });
  return { requests, frames, failures, timers, stop: stream.stop };
}

/** Let every pending fetch/read promise settle; injected timers never fire. */
async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('a 404 is terminal: exactly one request, then a typed not-found', async () => {
  const h = harness(async () => jsonResponse(NOT_FOUND_BODY, 404));
  await settle();

  assert.equal(h.requests.length, 1, 'the 404 was asked only once');
  assert.equal(h.timers.length, 0, 'no retry was scheduled');
  assert.equal(h.failures.length, 1);
  assert.equal(h.failures[0].kind, 'not_found');
  assert.equal(h.failures[0].status, 404);
  h.stop();
});

test('a 429 is terminal too, and keeps the server’s retry-after sentence', async () => {
  const h = harness(async () =>
    jsonResponse(
      { error: 'too_many_requests', message: 'Please retry after 3s.' },
      429
    )
  );
  await settle();

  assert.equal(h.requests.length, 1);
  assert.equal(h.timers.length, 0);
  assert.equal(h.failures.length, 1);
  assert.equal(h.failures[0].kind, 'rate_limited');
  assert.equal(h.failures[0].status, 429);
  assert.equal(h.failures[0].message, 'Please retry after 3s.');
  h.stop();
});

test('a 200 envelope saying Unauthorized is terminal, not a retry loop', async () => {
  // This is how the agent routes answer a signed-out watch: HTTP 200 with the
  // `respErr` envelope, not a 401.
  const h = harness(async () =>
    jsonResponse({ code: -1, message: 'Unauthorized' })
  );
  await settle();

  assert.equal(h.requests.length, 1);
  assert.equal(h.timers.length, 0);
  assert.equal(h.failures.length, 1);
  assert.equal(h.failures[0].kind, 'unauthorized');
  h.stop();
});

test('any other 200 failure envelope is a refusal, not a retry loop', async () => {
  // The route answers some failures as 200 + `code:-1`; none of them becomes a
  // stream on the next attempt, so none of them should spend the budget.
  const h = harness(async () =>
    jsonResponse({ code: -1, message: 'Durable Object unavailable' })
  );
  await settle();

  assert.equal(h.requests.length, 1);
  assert.equal(h.timers.length, 0);
  assert.equal(h.failures.length, 1);
  assert.equal(h.failures[0].kind, 'refused');
  assert.equal(h.failures[0].message, 'Durable Object unavailable');
  h.stop();
});

test('a 500 keeps the bounded retry', async () => {
  const h = harness(async () =>
    jsonResponse({ code: -1, message: 'Unable to complete the request' }, 500)
  );
  await settle();

  assert.equal(h.requests.length, 1);
  assert.equal(h.failures.length, 0, 'a 5xx is not reported yet');
  assert.equal(h.timers.length, 1, 'a retry was scheduled');

  h.timers.shift()?.();
  await settle();
  assert.equal(h.requests.length, 2, 'the retry reached the network');
  assert.equal(h.failures.length, 0);
  h.stop();
});

test('a network failure spends the budget and then says the stream is gone', async () => {
  const h = harness(async () => {
    throw new TypeError('network down');
  });
  await settle();
  assert.equal(h.requests.length, 1);
  assert.equal(h.failures.length, 0);

  for (let i = 0; i < MAX_STREAM_ATTEMPTS; i += 1) {
    h.timers.shift()?.();
    await settle();
  }

  assert.equal(h.requests.length, MAX_STREAM_ATTEMPTS + 1);
  assert.equal(h.timers.length, 0, 'no timer outlives the budget');
  assert.equal(h.failures.length, 1);
  assert.equal(h.failures[0].kind, 'unavailable');
  h.stop();
});

test('a live stream still applies frames and stops on a terminal end', async () => {
  const h = harness(
    async () =>
      new Response('data: {"kind":"end","reason":"stop"}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      })
  );
  await settle();

  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.frames, [{ kind: 'end', reason: 'stop' }]);
  assert.equal(h.failures.length, 0);
  assert.equal(h.timers.length, 0, 'a clean stop does not reconnect');
  h.stop();
});

test('the status classification is the documented table', () => {
  const terminal: Array<[number, StreamFailure['kind']]> = [
    [401, 'unauthorized'],
    [404, 'not_found'],
    [410, 'gone'],
    [429, 'rate_limited'],
  ];
  for (const [status, kind] of terminal) {
    assert.equal(classifyStreamRefusal({ status })?.kind, kind, String(status));
  }

  // A dropped connection, a proxy error page and an unexpected 403 may all be
  // transient, so they keep the retry; the plan names only the four above.
  for (const status of [403, 408, 500, 502, 503, 504]) {
    assert.equal(classifyStreamRefusal({ status }), null, String(status));
  }

  // Without a usable status, the envelope still says what happened.
  assert.equal(
    classifyStreamRefusal({ message: 'Unauthorized' })?.kind,
    'unauthorized'
  );
  assert.equal(
    classifyStreamRefusal({ reason: 'not_found' })?.kind,
    'not_found'
  );
  assert.equal(classifyStreamRefusal({ reason: 'archived' })?.kind, 'gone');
});

test('a not-found error renders as missing, not as an empty conversation', () => {
  const failure = streamFailureFromError(
    new ApiError(-1, 'Conversation not found', { reason: 'not_found' })
  );
  assert.ok(failure, 'the transcript read mapped to a typed failure');

  const view = applyStreamFailure(emptyView, failure);

  assert.equal(conversationMissing(view), true);
  // The two branches the page chooses between: a 404 must not take the "ask the
  // agent" one, which is what an empty conversation with a composer looked like.
  assert.equal(
    showsEmptyConversation(view),
    false,
    'a missing conversation is not an empty one'
  );
  assert.equal(showsEmptyConversation(emptyView), true);
  assert.equal(conversationMissing(emptyView), false);

  // Nothing can be sent into a conversation that does not exist, and nothing is
  // running in it.
  assert.equal(view.running, false);
  assert.equal(view.streamError, 'Conversation not found');
  assert.equal(view.entries.length, 0);
});

test('a removed conversation is missing; a generic failure is not', () => {
  const removed = streamFailureFromError(
    new ApiError(-1, 'Conversation 7 was removed', { reason: 'archived' })
  );
  assert.ok(removed);
  assert.equal(
    conversationMissing(applyStreamFailure(emptyView, removed)),
    true
  );

  const generic = applyStreamFailure(
    emptyView,
    streamFailure('unavailable', 0)
  );
  assert.equal(conversationMissing(generic), false);
  // It still refuses the empty placeholder: the page shows the error instead.
  assert.equal(showsEmptyConversation(generic), false);

  // A 500 on the transcript read is not terminal — the stream may still serve
  // the conversation, so the view must not be declared missing.
  assert.equal(
    streamFailureFromError(new ApiError(-1, 'Unable to complete the request')),
    null
  );
});

test('a fresh snapshot clears the refusal', () => {
  const failure = streamFailureFromError(
    new ApiError(-1, 'Conversation not found', { reason: 'not_found' })
  );
  assert.ok(failure);
  const failed = applyStreamFailure(emptyView, failure);
  assert.equal(conversationMissing(failed), true);

  const recovered = applyFrame(failed, {
    kind: 'snapshot',
    data: { entries: [] },
  });
  assert.equal(conversationMissing(recovered), false);
  assert.equal(recovered.streamError, undefined);
  // But it is an empty conversation again, which is now the honest state.
  assert.equal(showsEmptyConversation(recovered), true);
});
