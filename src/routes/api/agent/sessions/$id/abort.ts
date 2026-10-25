import { createFileRoute } from '@tanstack/react-router';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import { respData, respErr } from '@/lib/resp';

interface AbortBody {
  operationId?: string;
}

/**
 * Stop one operation, or the whole session when no id is given. The host
 * withdraws queued inputs and aborts the running work; the client learns the
 * outcome from the `end` frame on the events stream.
 */
async function POST({
  request,
  params,
}: {
  request: Request;
  params: { id: string };
}) {
  try {
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });
    if (!session?.user) return respErr('Unauthorized');

    const body = (await request.json().catch(() => ({}))) as AbortBody;
    const aborted = await sessionGatewayFor(session.user.id).abort({
      sessionId: params.id,
      operationId: body.operationId,
    });
    return respData({ aborted });
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Failed to abort');
  }
}

export const Route = createFileRoute('/api/agent/sessions/$id/abort')({
  server: {
    handlers: { POST },
  },
});
