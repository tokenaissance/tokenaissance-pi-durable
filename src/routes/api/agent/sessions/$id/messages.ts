import { createFileRoute } from '@tanstack/react-router';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import { respData, respErr } from '@/lib/resp';

interface SubmitBody {
  text?: string;
  operationId?: string;
  whenBusy?: 'followUp' | 'steer';
}

/** Current transcript of one conversation. */
async function GET({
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

    const messages = await sessionGatewayFor(session.user.id).messages(
      params.id
    );
    return respData(messages);
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Failed to read');
  }
}

/**
 * Submit a prompt. Returns as soon as the submission is durable; the answer
 * arrives on the events stream. `operationId` makes a retry idempotent, which
 * is why the client generates it rather than the server.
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

    const body = (await request.json()) as SubmitBody;
    const text = body.text?.trim();
    const operationId = body.operationId?.trim();
    if (!text) return respErr('text is required');
    if (!operationId) return respErr('operationId is required');

    const receipt = await sessionGatewayFor(session.user.id).submit({
      sessionId: params.id,
      text,
      operationId,
      whenBusy: body.whenBusy,
    });
    // 202: the submission is durable, the answer is not. The drawing asks for
    // exactly this (202 {receipt, accepted}) so a client can tell "accepted" from
    // "already answered" without inspecting the body.
    const envelope = respData(receipt);
    return new Response(envelope.body, {
      status: 202,
      headers: envelope.headers,
    });
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Failed to submit');
  }
}

export const Route = createFileRoute('/api/agent/sessions/$id/messages')({
  server: {
    handlers: { GET, POST },
  },
});
