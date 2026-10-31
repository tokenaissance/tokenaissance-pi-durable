import { createFileRoute } from '@tanstack/react-router';
import {
  AGENT_QUOTA,
  claimUserQuota,
  limitAgentRequest,
} from '@/server/agent/limits';
import {
  conversationNotFound,
  isArchivedConversation,
  isUnknownConversation,
  sessionErrorResponse,
} from '@/server/agent/session-errors';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import { recordEvent } from '@/modules/events/service';
import { respData, respErr } from '@/lib/resp';

/**
 * Archive one conversation.
 *
 * The host has no delete, so this removes the conversation from the user's list
 * rather than erasing pi's rows (see `AgentSession.remove`). 404-shaped answer
 * when the id is unknown, so a stale tab cannot silently "succeed".
 */
async function DELETE({
  request,
  params,
}: {
  request: Request;
  params: { id: string };
}) {
  // IP bucket before auth, as on every agent route.
  const ipLimited = limitAgentRequest(request, 'delete', AGENT_QUOTA.abort);
  if (ipLimited) return ipLimited;

  try {
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });
    if (!session?.user) return respErr('Unauthorized');

    const gateway = sessionGatewayFor(session.user.id);
    const quotaLimited = await claimUserQuota(
      gateway,
      request,
      'delete',
      session.user.id
    );
    if (quotaLimited) return quotaLimited;

    // `remove()` tombstones an id it does not recognise, so a stale tab or a
    // guessed id used to answer 200 `{removed:true}`. Ask the object first: only
    // a conversation this user owns may be removed. A subagent's child and a
    // never-used id answer the same 404 and `remove()` is never reached. An
    // archived conversation is still the user's, so its second delete stays the
    // idempotent 200 it always was.
    try {
      await gateway.messages(params.id);
    } catch (error) {
      if (isUnknownConversation(error)) return conversationNotFound();
      if (!isArchivedConversation(error)) throw error;
    }

    const removed = await gateway.remove(params.id);
    if (!removed) {
      // Busy: the container would be disposed under the running task.
      return respErr('This conversation is still running. Stop it first.');
    }

    await recordEvent({
      userId: session.user.id,
      kind: 'agent_session_deleted',
      detail: { sessionId: params.id },
    });

    return respData({ removed });
  } catch (error) {
    // A child or unknown id is the shared 404; a real failure is a generic 500
    // that does not echo the object's message.
    return sessionErrorResponse(error);
  }
}

export const Route = createFileRoute('/api/agent/sessions/$id/')({
  server: {
    handlers: { DELETE },
  },
});
