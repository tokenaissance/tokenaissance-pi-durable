import { createFileRoute } from '@tanstack/react-router';
import {
  AGENT_QUOTA,
  claimUserQuota,
  limitAgentRequest,
} from '@/server/agent/limits';
import { sessionErrorResponse } from '@/server/agent/session-errors';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import { recordEvent } from '@/modules/events/service';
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
  // IP bucket before auth: an unauthenticated flood must not reach the auth path.
  const ipLimited = limitAgentRequest(request, 'abort', AGENT_QUOTA.abort);
  if (ipLimited) return ipLimited;

  try {
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });
    if (!session?.user) return respErr('Unauthorized');
    // Per-user budget, claimed in the object (global for this user across
    // isolates). Falls back to the in-isolate map during a rollout.
    const quotaLimited = await claimUserQuota(
      sessionGatewayFor(session.user.id),
      request,
      'abort',
      session.user.id
    );
    if (quotaLimited) return quotaLimited;

    const body = (await request.json().catch(() => ({}))) as AbortBody;
    const aborted = await sessionGatewayFor(session.user.id).abort({
      sessionId: params.id,
      operationId: body.operationId,
    });
    // Audit: the transcript shows that a run ended, never who ended it, so a
    // stop would otherwise leave no record that the user asked. `aborted` is
    // recorded either way — `false` means "asked, nothing was running", and
    // support needs to tell that apart from a run that kept going.
    await recordEvent({
      userId: session.user.id,
      kind: 'agent_run_aborted',
      detail: {
        sessionId: params.id,
        aborted,
        ...(body.operationId ? { operationId: body.operationId } : {}),
      },
    });
    return respData({ aborted });
  } catch (error) {
    // A child or unknown id is the shared 404; a real failure is a generic 500
    // that does not echo the object's message.
    return sessionErrorResponse(error);
  }
}

export const Route = createFileRoute('/api/agent/sessions/$id/abort')({
  server: {
    handlers: { POST },
  },
});
