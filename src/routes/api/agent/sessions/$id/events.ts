import { createFileRoute } from '@tanstack/react-router';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import type { StreamFrame } from '@/modules/agent/domain';
import { respErr } from '@/lib/resp';

/**
 * How long one connection may live before the client is asked to reconnect.
 * A rotation bounds how long a single Worker invocation holds a DO stream, and
 * caps how much a half-dead connection can miss.
 */
const ROTATE_MS = 15 * 60 * 1000;

/**
 * Backlog guard. If frames arrive faster than this inside one second, the
 * consumer is not keeping up (slow network, backgrounded tab), so we end with
 * `lag` and let the client reconnect into a fresh snapshot instead of buffering
 * without bound.
 */
const LAG_WINDOW_MS = 1_000;
const LAG_MAX_FRAMES = 500;

const encoder = new TextEncoder();

function encode(frame: StreamFrame): Uint8Array {
  return encoder.encode(
    `event: ${frame.kind}\ndata: ${JSON.stringify(frame)}\n\n`
  );
}

/**
 * `text/event-stream` for one conversation.
 *
 * The DO hands us a `ReadableStream<StreamFrame>`; this route is a codec plus a
 * supervisor. It never inspects or rewrites frames — `snapshot` still means
 * "rebuild", `batch` "append", `end` "close" on the client.
 *
 * Two end reasons originate *here* rather than in the host (which only emits
 * stopped/cancelled/session_closed/retired/listener_error):
 * - `rotate` — the connection hit ROTATE_MS and should be re-established.
 * - `lag` — frames arrived faster than the consumer drained them.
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
  // Same envelope as every other agent route: a missing AUTH_SECRET or a bad
  // cookie must read as a 200 respErr, not an unhandled 500.
  let session;
  try {
    session = await getAuth().api.getSession({ headers: request.headers });
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Unauthorized');
  }
  if (!session?.user) return respErr('Unauthorized');

  const frames = await sessionGatewayFor(session.user.id).watch(params.id);
  const reader = frames.getReader();
  const startedAt = Date.now();

  let closed = false;
  let recentFrames: number[] = [];

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return;

      if (Date.now() - startedAt >= ROTATE_MS) {
        closed = true;
        controller.enqueue(encode({ kind: 'end', reason: 'rotate' }));
        controller.close();
        await reader.cancel();
        return;
      }

      try {
        const { value, done } = await reader.read();
        if (closed) return;
        if (done) {
          // The host closed without an `end` frame (listener retired, session
          // closed). Tell the client so it stops waiting on a dead stream.
          closed = true;
          controller.enqueue(encode({ kind: 'end', reason: 'error' }));
          controller.close();
          return;
        }

        const now = Date.now();
        recentFrames = recentFrames.filter((at) => now - at < LAG_WINDOW_MS);
        recentFrames.push(now);
        if (recentFrames.length > LAG_MAX_FRAMES) {
          closed = true;
          controller.enqueue(encode({ kind: 'end', reason: 'lag' }));
          controller.close();
          await reader.cancel();
          return;
        }

        controller.enqueue(encode(value));
      } catch {
        if (closed) return;
        closed = true;
        controller.enqueue(encode({ kind: 'end', reason: 'error' }));
        controller.close();
      }
    },
    async cancel(reason) {
      // A dropped browser must stop the host listener, not leak it.
      closed = true;
      await reader.cancel(reason);
    },
  });

  // Defence in depth: if the request is aborted while `pull` is awaiting the
  // host, cancel the reader so the DO stops producing.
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
