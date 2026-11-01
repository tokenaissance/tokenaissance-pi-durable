import { createFileRoute } from '@tanstack/react-router';
import {
  AGENT_QUOTA,
  claimUserQuota,
  limitAgentRequest,
  quotaResponse,
} from '@/server/agent/limits';
import { startWatch } from '@/server/agent/session-errors';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import { respErr } from '@/lib/resp';

/**
 * How long one connection may live before the client is asked to reconnect.
 * A rotation bounds how long a single Worker invocation holds a DO stream.
 */
const ROTATE_MS = 15 * 60 * 1000;

/**
 * An idle stream still speaks. A comment frame every 15s keeps proxies, load
 * balancers and the browser from treating a quiet conversation as a dead
 * connection; SSE clients ignore it (it carries no `data:` field), so it never
 * reaches the reducer.
 */
const HEARTBEAT_MS = 15 * 1000;

/**
 * How long the host may go without forwarding a byte before this stream is
 * treated as detached. Closing with `rotate` makes the client reconnect into a
 * fresh snapshot instead of holding a pipe that will never speak again. This is
 * the backstop for an eviction whose transport has not noticed yet; `pull`
 * reports a broken pipe as `host_lost` as soon as it sees one.
 */
const IDLE_ROTATE_MS = 5 * 60 * 1000;

/**
 * There is deliberately no `lag` guard on this route.
 *
 * The heuristic it replaces counted `pull` calls per second, and `pull` runs
 * only when the consumer wants more: the stream calls it after the reader takes
 * the previous chunk, so the count measures the consumer's own pace. It could
 * therefore never fire for a slow consumer (a slow consumer simply pulls
 * slower) and it did fire for a fast one whenever the host produced more than
 * 500 frames inside a second — a snapshot plus a long batch, which is a burst,
 * not lag. The backlog it claimed to bound cannot accumulate here either: one
 * `pull` reads one host chunk and enqueues one chunk into a queue whose
 * high-water mark is one chunk, so a consumer that stops reading stops `pull`
 * and the backpressure reaches the host reader. What still recycles a
 * connection is measured, not inferred: ROTATE_MS and IDLE_ROTATE_MS below.
 * (`lag` remains a reason the *client* tolerates and reconnects on, so an older
 * server still speaking it stays compatible.)
 */

const encoder = new TextEncoder();
const keepalive = encoder.encode(': keepalive\n\n');

function endFrame(reason: string): Uint8Array {
  return encoder.encode(
    `event: end\ndata: ${JSON.stringify({ kind: 'end', reason })}\n\n`
  );
}

/**
 * `text/event-stream` for one conversation.
 *
 * The DO already emits SSE text as bytes — RPC can only stream bytes, so frame
 * encoding happens there — which leaves this route a pipe plus a supervisor. It
 * never parses or rewrites frames: the client still treats `snapshot` as a
 * rebuild, `batch` as an append and `end` as the close signal.
 *
 * Two end reasons originate *here* rather than in the host (which only emits
 * stopped/cancelled/session_closed/retired/listener_error):
 * - `rotate` — the connection hit ROTATE_MS, or the host went idle for
 *   IDLE_ROTATE_MS.
 * - `host_lost` — the host pipe ended or threw without forwarding its own end.
 *   That is an eviction or a deploy, not a failed run: the client reconnects
 *   into a fresh snapshot. It must not read as a terminal `error`.
 * The client reconnects on both, and on the host's `retired` (the document
 * incarnation is gone, which is what a deploy looks like from the host side).
 * Every other host reason is final.
 *
 * Same-origin cookie auth: `EventSource` cannot send credentials headers, so the
 * browser uses `fetch(..., { credentials: 'include' })` and reads the body.
 */
async function GET({
  request,
  params,
}: {
  request: Request;
  params: { id: string };
}) {
  // IP bucket before auth, then the per-account bucket below. The stream is
  // long-lived, so this guards against a reconnect loop rather than steady use.
  const ipLimited = limitAgentRequest(request, 'watch', AGENT_QUOTA.watch);
  if (ipLimited) return ipLimited;

  // Same envelope as every other agent route: a missing AUTH_SECRET or a bad
  // cookie must read as a 200 respErr, not an unhandled 500.
  let session;
  try {
    session = await getAuth().api.getSession({ headers: request.headers });
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Unauthorized');
  }
  if (!session?.user) return respErr('Unauthorized');
  // Per-user budget, claimed in the object (global for this user across
  // isolates). Falls back to the in-isolate map during a rollout.
  const quotaLimited = await claimUserQuota(
    sessionGatewayFor(session.user.id),
    request,
    'watch',
    session.user.id
  );
  if (quotaLimited) return quotaLimited;

  // `watch()` throws before returning a stream for an unknown id, a subagent's
  // child, or an archived conversation. Starting it through the helper turns
  // those into the same 404 body every other route answers instead of letting
  // the throw escape as an unhandled 500.
  const started = await startWatch(
    sessionGatewayFor(session.user.id),
    session.user.id,
    params.id
  );
  if (!started.ok) return started.response;
  const frames = started.frames;
  const reader = frames.getReader();
  const startedAt = Date.now();

  let closed = false;
  // Whether the host's own `end` frame already went downstream. A second,
  // fabricated end after it would overwrite the real reason on the client.
  let forwardedEnd = false;
  /** Last time a *host* chunk went downstream. Heartbeats do not count. */
  let lastForwardedAt = startedAt;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const decoder = new TextDecoder();
  let tail = '';

  const stopHeartbeat = () => {
    if (heartbeat === undefined) return;
    clearInterval(heartbeat);
    heartbeat = undefined;
  };

  const closeWith = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    reason: string,
    fabricate = true
  ) => {
    // `pull`, the heartbeat and `cancel` all race to close; the first one wins
    // and later attempts must not enqueue into an already-closed controller.
    if (closed) return;
    closed = true;
    stopHeartbeat();
    if (fabricate) controller.enqueue(endFrame(reason));
    controller.close();
    void reader.cancel();
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // `pull` only runs while the consumer wants more, so it cannot notice a
      // host that has stopped speaking: the timer is what keeps the connection
      // warm and what bounds a stream that has gone quiet for good.
      heartbeat = setInterval(() => {
        if (closed) return;
        const now = Date.now();
        if (
          now - startedAt >= ROTATE_MS ||
          now - lastForwardedAt >= IDLE_ROTATE_MS
        ) {
          closeWith(controller, 'rotate', !forwardedEnd);
          return;
        }
        try {
          controller.enqueue(keepalive);
        } catch {
          // The consumer went away between ticks without cancelling us. Stop
          // writing: there is nothing left to keep alive.
          closed = true;
          stopHeartbeat();
        }
      }, HEARTBEAT_MS);
    },
    async pull(controller) {
      if (closed) return;

      if (Date.now() - startedAt >= ROTATE_MS) {
        closeWith(controller, 'rotate', !forwardedEnd);
        return;
      }

      try {
        const { value, done } = await reader.read();
        if (closed) return;
        if (done) {
          // If the host's `end` already went through, close silently: the
          // client has the real reason. Otherwise the pipe died — an eviction or
          // a deploy — and `host_lost` tells the client to reconnect instead of
          // blaming the run.
          closeWith(controller, 'host_lost', !forwardedEnd);
          return;
        }

        const now = Date.now();

        // The DO emits one frame per chunk; the tail closes the case where a
        // transport splits `event: end` across two reads. Match the SSE field
        // at a frame boundary, not the bytes: a transcript may legitimately
        // contain the text "event: end" inside its JSON.
        const text = decoder.decode(value, { stream: true });
        const window = tail + text;
        tail = text.slice(-16);
        controller.enqueue(value);
        lastForwardedAt = now;
        // Only once the chunk is downstream: an enqueue that throws is a host
        // failure, and the catch below still has to tell the client about it.
        if (/(?:^|\n\n)event: end\r?\n/.test(window)) {
          forwardedEnd = true;
          // The host is closing; a heartbeat between its `end` and `done` has
          // nothing left to keep alive.
          stopHeartbeat();
        }
      } catch {
        if (closed) return;
        closeWith(controller, 'host_lost', !forwardedEnd);
      }
    },
    async cancel(reason) {
      // A dropped browser must stop the host listener, not leak it.
      closed = true;
      stopHeartbeat();
      await reader.cancel(reason);
    },
  });

  // Defence in depth: if the request is aborted while `pull` awaits the host,
  // cancel the reader so the DO stops producing.
  request.signal.addEventListener('abort', () => {
    closed = true;
    stopHeartbeat();
    void reader.cancel('client aborted');
  });

  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      // no-transform keeps proxies from buffering the stream away.
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // Cloudflare-specific: disable its own response buffering.
      'x-accel-buffering': 'no',
    },
  });
}

export const Route = createFileRoute('/api/agent/sessions/$id/events')({
  server: {
    handlers: { GET },
  },
});
