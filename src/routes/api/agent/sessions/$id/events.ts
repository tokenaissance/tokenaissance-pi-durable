import { createFileRoute } from '@tanstack/react-router';
import {
  AGENT_QUOTA,
  claimUserQuota,
  limitAgentRequest,
  quotaResponse,
} from '@/server/agent/limits';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import { respErr } from '@/lib/resp';

/**
 * How long one connection may live before the client is asked to reconnect.
 * A rotation bounds how long a single Worker invocation holds a DO stream.
 */
const ROTATE_MS = 15 * 60 * 1000;

/**
 * Backlog guard: this many host chunks inside one second means the consumer is
 * not draining (slow network, backgrounded tab), so we end with `lag` and let it
 * reconnect into a fresh snapshot instead of buffering without bound.
 */
const LAG_WINDOW_MS = 1_000;
const LAG_MAX_CHUNKS = 500;

const encoder = new TextEncoder();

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
 * - `rotate` — the connection hit ROTATE_MS.
 * - `lag` — chunks arrived faster than the consumer drained them.
 * The client reconnects on both and treats every host reason as final.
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
    AGENT_QUOTA.watch,
    session.user.id
  );
  if (quotaLimited) return quotaLimited;

  const frames = await sessionGatewayFor(session.user.id).watch(params.id);
  const reader = frames.getReader();
  const startedAt = Date.now();

  let closed = false;
  let recentChunks: number[] = [];

  const closeWith = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    reason: string
  ) => {
    closed = true;
    controller.enqueue(endFrame(reason));
    controller.close();
    void reader.cancel();
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return;

      if (Date.now() - startedAt >= ROTATE_MS) {
        closeWith(controller, 'rotate');
        return;
      }

      try {
        const { value, done } = await reader.read();
        if (closed) return;
        if (done) {
          // The host closed without an `end` frame, so tell the client rather
          // than leaving it waiting on a dead stream.
          closeWith(controller, 'error');
          return;
        }

        const now = Date.now();
        recentChunks = recentChunks.filter((at) => now - at < LAG_WINDOW_MS);
        recentChunks.push(now);
        if (recentChunks.length > LAG_MAX_CHUNKS) {
          closeWith(controller, 'lag');
          return;
        }

        controller.enqueue(value);
      } catch {
        if (closed) return;
        closeWith(controller, 'error');
      }
    },
    async cancel(reason) {
      // A dropped browser must stop the host listener, not leak it.
      closed = true;
      await reader.cancel(reason);
    },
  });

  // Defence in depth: if the request is aborted while `pull` awaits the host,
  // cancel the reader so the DO stops producing.
  request.signal.addEventListener('abort', () => {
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
