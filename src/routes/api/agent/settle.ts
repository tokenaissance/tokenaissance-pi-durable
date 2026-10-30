/**
 * POST /api/agent/settle — charge the tokens a finished run spent.
 *
 * Layer: Interface Adapters. Called by the AgentSession object over a self
 * service binding, never by a browser: the caller authenticates with a shared
 * secret, and the payload is the object's own accounting. A client that could
 * reach this endpoint could pay nothing.
 *
 * Pricing: `agent_credits_per_1k_tokens` credits per 1,000 tokens, rounded up,
 * minimum one. The prompt's reservation is subtracted — settlement charges the
 * difference, never the whole bill. A run whose balance cannot cover the
 * remainder is charged what is left and recorded as a shortfall: existing work
 * is never cut off mid-run.
 *
 * Idempotent by `operationId`: the ledger's unique `transaction_no`
 * (`agent_settle:<operationId>`) makes a retried or replayed POST debit once.
 */
import { createFileRoute } from '@tanstack/react-router';
import { eq } from 'drizzle-orm';

import { db } from '@/core/db';
import { user } from '@/config/db/schema';
import { planSettlement, settleKey } from '@/modules/agent/domain/settlement';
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
          operationId?: string;
          tokens?: number;
          watermark?: number;
          reserved?: number;
        } | null;
        if (
          !body?.userId ||
          !body.sessionId ||
          !body.operationId ||
          typeof body.tokens !== 'number' ||
          !Number.isFinite(body.tokens) ||
          body.tokens <= 0
        ) {
          return respErr(
            'userId, sessionId, operationId and tokens are required',
            { status: 400 }
          );
        }

        const configs = await getAllConfigs();
        const perThousand = Number(configs.agent_credits_per_1k_tokens ?? '1');
        const rate =
          Number.isFinite(perThousand) && perThousand > 0 ? perThousand : 1;

        const reservedRaw = Number(body.reserved ?? 0);
        const reserved = Number.isFinite(reservedRaw)
          ? Math.max(0, Math.floor(reservedRaw))
          : 0;
        const watermarkRaw = Number(body.watermark ?? 0);
        // A non-finite watermark would make the shortfall event fail validation
        // and disappear; the marker matters more than the exact number.
        const watermark = Number.isFinite(watermarkRaw) ? watermarkRaw : 0;

        const balance = await getBalance(body.userId);
        const plan = planSettlement({
          tokens: body.tokens,
          rate,
          reserved,
          balance,
        });

        let charged = 0;
        if (plan.charged > 0) {
          // The reservation row carries the customer's email; a settlement row
          // must too, or the ledger reads as a decrement with no matching record
          // when it is filtered by email (which is how the admin timeline reads
          // it).
          const [owner] = await db()
            .select({ email: user.email })
            .from(user)
            .where(eq(user.id, body.userId))
            .limit(1);

          const result = await consume({
            userId: body.userId,
            userEmail: owner?.email ?? undefined,
            credits: plan.charged,
            scene: 'agent_prompt',
            description: `Agent tokens (${body.tokens})`,
            transactionNo: settleKey(
              body.userId,
              body.sessionId,
              body.operationId
            ),
            metadata: JSON.stringify({
              operationId: body.operationId,
              sessionId: body.sessionId,
              watermark,
            }),
          });
          // A failed consume (a concurrent spend took the balance between the
          // read and the write) charges nothing; the shortfall below records the
          // rest. An unchecked consume is how a customer was charged for credits
          // that never left the account.
          if (result.success) charged = plan.charged;
        }

        const shortfall = Math.max(0, plan.owed - reserved - charged);
        if (shortfall > 0) {
          // A debt marker rather than a blocked run: the customer already has
          // the answer, and the next prompt is refused by the reservation. A
          // zero-credit grant row would corrupt the ledger, so this is an event.
          await recordEvent({
            userId: body.userId,
            kind: 'agent_tokens_shortfall',
            detail: {
              sessionId: body.sessionId,
              operationId: body.operationId,
              tokens: body.tokens,
              watermark,
              shortfall,
            },
          }).catch(() => {});
        }

        return respData({ charged, owed: plan.owed, shortfall });
      },
    },
  },
});
