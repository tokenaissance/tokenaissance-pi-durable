import { createFileRoute } from '@tanstack/react-router';
import { chargeAgentPrompt, type ChargeResult } from '@/server/agent/billing';
import { computerAllowedForUser } from '@/server/agent/computer-gate';
import { execAllowedFor } from '@/server/agent/exec-gate';
import {
  AGENT_QUOTA,
  claimUserQuota,
  limitAgentRequest,
  quotaResponse,
} from '@/server/agent/limits';
import {
  isArchivedConversation,
  isWorkspaceFullConversation,
  sessionErrorResponse,
  workspaceFullBytes,
} from '@/server/agent/session-errors';
import { sessionGatewayFor } from '@/server/agent/session-gateway';
import { logAgentError } from '@/server/agent/telemetry';

import { getAuth } from '@/core/auth';
import { refundKey, reservationKey } from '@/modules/agent/domain';
import { revoke } from '@/modules/credits/service';
import { recordEvent } from '@/modules/events/service';
import { respData, respErr, respJson } from '@/lib/resp';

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
    // Unknown and child ids answer the shared 404; everything else is a 500
    // whose body does not repeat the object's error text.
    return sessionErrorResponse(error);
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
  // IP bucket before auth: an unauthenticated flood must not reach the auth path.
  const ipLimited = limitAgentRequest(request, 'submit', AGENT_QUOTA.submit);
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
      'submit',
      session.user.id
    );
    if (quotaLimited) return quotaLimited;

    const body = (await request.json()) as SubmitBody;
    const text = body.text?.trim();
    const operationId = body.operationId?.trim();
    if (!text) return respErr('text is required');
    if (!operationId) return respErr('operationId is required');

    // Billing: one credit unless an admin sets `agent_credits_per_prompt`
    // (explicit `0` = free; anything unparsable charges the default and warns).
    // The charge is the run's reservation, settled against real tokens when it
    // ends; a free prompt carries that decision into settlement.
    let charge: ChargeResult | undefined;
    try {
      charge = await chargeAgentPrompt({
        userId: session.user.id,
        userEmail: session.user.email,
        operationId,
      });
      if (!charge.ok) {
        // `data.reason` is what the UI acts on: it must not parse the message to
        // decide whether to offer the purchase route.
        return respJson(
          -1,
          'Insufficient credits. Purchase more credits to keep using the agent.',
          { reason: 'insufficient_credits', credits: charge.credits },
          { status: 402 }
        );
      }

      // Code execution is off unless the deployment says otherwise *and* this
      // user is on the allowlist. Resolved here because this is where the
      // config table and the signed-in identity are both available; the object
      // receives the answer, not the settings.
      const exec = await execAllowedFor({
        id: session.user.id,
        email: session.user.email,
      });
      // The same two-part gate for the workspace file tools: switch + allowlist,
      // resolved where the config table and the identity are both reachable. The
      // object checks its own binding and degrades to the container tools if it
      // is absent.
      const computer = await computerAllowedForUser({
        id: session.user.id,
        email: session.user.email,
      });

      const receipt = await sessionGatewayFor(session.user.id).submit({
        sessionId: params.id,
        text,
        operationId,
        whenBusy: body.whenBusy,
        reserved: charge.credits,
        // A free prompt (explicitly configured `0`) tells settlement not to
        // charge the tokens it is about to spend.
        freeRun: charge.free,
        exec,
        computer,
      });
      // Audit: the submission is what spends model tokens.
      await recordEvent({
        userId: session.user.id,
        kind: 'agent_prompt_submitted',
        detail: { sessionId: params.id, chars: text.length },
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
      // The credits were taken but the prompt was not accepted: put them back.
      // Keyed by the operation so a retried request cannot refund twice.
      // Only a debit this request created may be refunded: on a retry the row
      // belongs to the earlier attempt, and returning it would credit a refund for
      // a charge that attempt may still be running against.
      if (charge?.ok && charge.reserved > 0 && charge.created) {
        await revoke({
          userId: session.user.id,
          userEmail: session.user.email,
          credits: charge.reserved,
          // The refund's own key makes a repeat a no-op; the debit's key lets
          // the ledger adapter restore the exact grants the reservation
          // consumed, rather than minting unrelated credits.
          transactionNo: refundKey(session.user.id, operationId),
          debitTransactionNo: reservationKey(session.user.id, operationId),
          description: `Agent prompt refund (${operationId})`,
        }).catch((refundError: unknown) => {
          logAgentError('billing.refund_failed', refundError, { operationId });
        });
      }
      throw error;
    }
  } catch (error) {
    logAgentError('submit.failed', error, { sessionId: params.id });
    // A full workspace is a state the user can fix by deleting files, so it answers with a
    // reason the UI can act on (like insufficient credits), not a generic failure.
    // A conversation the user removed answers 410: the request was understood and
    // will never succeed, unlike the generic 500 the outer catch would produce.
    // Both classes are matched by name: they were thrown inside the Durable Object,
    // and RPC keeps the name while dropping the prototype.
    if (isArchivedConversation(error)) {
      return respJson(
        -1,
        error.message,
        { reason: 'archived' },
        { status: 410 }
      );
    }
    if (isWorkspaceFullConversation(error)) {
      const bytes = workspaceFullBytes(error);
      return respJson(
        -1,
        error.message,
        {
          reason: 'workspace_full',
          ...(bytes === undefined ? {} : { bytes }),
        },
        {
          status: 413,
        }
      );
    }
    // Unknown and child ids answer the shared 404; a real failure is a 500 with
    // a generic body, never the object's message.
    return sessionErrorResponse(error);
  }
}

export const Route = createFileRoute('/api/agent/sessions/$id/messages')({
  server: {
    handlers: { GET, POST },
  },
});
