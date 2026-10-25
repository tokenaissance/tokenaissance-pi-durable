import { createFileRoute } from '@tanstack/react-router';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import type { StreamFrame } from '@/modules/agent/domain';
import { respErr } from '@/lib/resp';

/**
 * `text/event-stream` for one conversation.
 *
 * The DO hands us a `ReadableStream<StreamFrame>`; this route is only a codec:
 * one SSE `event:` per frame kind, `data:` carrying the frame verbatim. The
 * client treats `snapshot` as a full reset, `batch` as an append, and `end` as
 * the close signal — it holds no second copy of the transcript.
 *
 * Same-origin cookie auth: `EventSource` cannot send credentials headers, so
 * the browser client uses `fetch(..., { credentials: 'include' })` and reads
 * the body, exactly as the SSE drawing specifies.
 */
async function GET({
  request,
  params,
}: {
  request: Request;
  params: { id: string };
}) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session?.user) return respErr('Unauthorized');

  const frames = await sessionGatewayFor(session.user.id).watch(params.id);
  const encoder = new TextEncoder();

  // A dropped connection must stop the host listener, not leak it.
  request.signal.addEventListener('abort', () => {
    void frames.cancel();
  });

  const body = frames.pipeThrough(
    new TransformStream<StreamFrame, Uint8Array>({
      transform(frame, controller) {
        controller.enqueue(
          encoder.encode(
            `event: ${frame.kind}\ndata: ${JSON.stringify(frame)}\n\n`
          )
        );
      },
    })
  );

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
