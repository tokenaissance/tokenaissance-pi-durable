/**
 * POST /api/agent/settle — charge the tokens a finished run spent.
 *
 * Layer: Interface Adapters. Called by the AgentSession object over a self
 * service binding, never by a browser: the caller authenticates with a shared
 * secret, and the payload is the object's own accounting. A client that could
 * reach this endpoint could pay nothing.
 *
 * Pricing: `agent_credits_per_1k_tokens` credits per 1,000 tokens, rounded up,
 * minimum one (the reservation already taken at submit). A run whose balance
 * cannot cover the remainder is charged what is left and recorded as a
 * shortfall — existing work is never cut off mid-run.
 */
import { createFileRoute } from '@tanstack/react-router';
import { eq } from 'drizzle-orm';

import { db } from '@/core/db';
import { user } from '@/config/db/schema';
import { getAllConfigs } from '@/modules/config/service';
import { consume, getBalance } from '@/modules/credits/service';
import { recordEvent } from '@/modules/events/service';
import { respData, respErr } from '@/lib/resp';

export const Route = createFileRoute('/api/agent/settle')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const secret = process.env.AGENT_SETTLE_SECRET;
        if (!secret || request.headers.get('x-agent-settle') !== secret) {
          return respErr('Forbidden', { status: 403 });
        }

        const body = (await request.json().catch(() => null)) as {
          userId?: string;
          sessionId?: string;
          tokens?: number;
        } | null;
        if (!body?.userId || !body?.sessionId || !body.tokens) {
          return respErr('userId, sessionId and tokens are required', {
            status: 400,
          });
        }

        const configs = await getAllConfigs();
        const perThousand = Number(configs.agent_credits_per_1k_tokens ?? '1');
        const rate =
          Number.isFinite(perThousand) && perThousand > 0 ? perThousand : 1;
        // Rounded up: a 1-token answer still costs the minimum, and 1,001 tokens
        // cost two credits rather than one.
        const owed = Math.max(1, Math.ceil((body.tokens * rate) / 1000));
        const extra = owed - 1; // the reservation covered the first credit

        if (extra <= 0) {
          return respData({ charged: 0, owed, shortfall: 0 });
        }

        // The reservation row carries the customer's email; a settlement row must
        // too, or the ledger reads as a decrement with no matching record when it
        // is filtered by email (which is how the admin timeline reads it).
        const [owner] = await db()
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, body.userId))
          .limit(1);

        const balance = await getBalance(body.userId);
        const charged = Math.min(extra, Math.max(0, balance));
        if (charged > 0) {
          await consume({
            userId: body.userId,
            userEmail: owner?.email ?? undefined,
            credits: charged,
            scene: 'agent_prompt',
            description: `Agent tokens (${body.tokens})`,
          });
        }

        const shortfall = extra - charged;
        if (shortfall > 0) {
          // A debt marker rather than a blocked run: the customer already has
          // the answer, and the next prompt is refused by the reservation. A
          // zero-credit grant row would corrupt the ledger, so this is an event.
          await recordEvent({
            userId: body.userId,
            kind: 'agent_tokens_shortfall',
            detail: {
              sessionId: body.sessionId,
              tokens: body.tokens,
              shortfall,
            },
          }).catch(() => {});
        }

        return respData({ charged, owed, shortfall });
      },
    },
  },
});
