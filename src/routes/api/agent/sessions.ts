import { createFileRoute } from '@tanstack/react-router';
import {
  AGENT_QUOTA,
  claimUserQuota,
  limitAgentRequest,
  quotaResponse,
} from '@/server/agent/limits';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import { recordEvent } from '@/modules/events/service';
import { respData, respErr } from '@/lib/resp';

async function GET({ request }: { request: Request }) {
  try {
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });

    if (!session?.user) return respErr('Unauthorized');

    const sessions = await sessionGatewayFor(session.user.id).list();
    return respData(sessions);
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Failed to list');
  }
}

async function POST({ request }: { request: Request }) {
  // IP bucket before auth: an unauthenticated flood must not reach the auth path.
  const ipLimited = limitAgentRequest(
    request,
    'sessions',
    AGENT_QUOTA.createSession
  );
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
      'create',
      AGENT_QUOTA.createSession,
      session.user.id
    );
    if (quotaLimited) return quotaLimited;

    const created = await sessionGatewayFor(session.user.id).create();
    // Audit: the admin timeline shows who started an agent session.
    await recordEvent({
      userId: session.user.id,
      kind: 'agent_session_created',
      detail: { sessionId: created.id },
    });
    return respData(created);
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Failed to create');
  }
}

export const Route = createFileRoute('/api/agent/sessions')({
  server: {
    handlers: { GET, POST },
  },
});
