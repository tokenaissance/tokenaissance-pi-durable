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
 * A run whose prompt was free by configuration carries `freeRun` on its intent.
 * It owes nothing at any token count: `planSettlement` returns zeros and the
 * route writes no settlement row. The flag is the prompt's decision, carried
 * through the object, so a late or replayed settlement cannot charge a run the
 * prompt already gave away.
 *
 * Idempotent by `operationId`: the ledger's unique `transaction_no`
 * (`agent_settle:<userId>:<sessionId>:<operationId>`) makes a retried or
 * replayed POST debit once. A replay returns the plan the first POST recorded
 * rather than pricing the run again: the balance may have moved since, and
 * charging a different amount for the same operation (plus a shortfall the
 * first settlement never saw) is not idempotency.
 */
import { createFileRoute } from '@tanstack/react-router';
import { logAgentError } from '@/server/agent/telemetry';
import { eq } from 'drizzle-orm';

import { db } from '@/core/db';
import { user } from '@/config/db/schema';
import {
  planSettlement,
  settleKey,
  settlementPlanFromMetadata,
} from '@/modules/agent/domain/settlement';
import { getAllConfigs } from '@/modules/config/service';
import {
  consume,
  getBalance,
  getCreditByTransactionNo,
  recordSettlement,
} from '@/modules/credits/service';
import { recordEvent } from '@/modules/events/service';
import { respData, respErr } from '@/lib/resp';

/**
 * The plan a settlement row already recorded.
 *
 * Rows written before the plan was persisted still prove the debit happened, so
 * the response echoes the row instead of pricing the run again with today's
 * balance.
 */
function recordedPlan(row: { metadata: string | null; credits: number }): {
  owed: number;
  charged: number;
  shortfall: number;
} {
  const plan = settlementPlanFromMetadata(row.metadata);
  if (plan) return plan;
  const charged = Math.max(0, -row.credits);
  return { owed: charged, charged, shortfall: 0 };
}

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
          /** The prompt was free by configuration; this run owes nothing. */
          freeRun?: boolean;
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

        // A replay must echo the plan the first POST recorded. `settleKey` is
        // unique, so a row here means the operation was already priced; the
        // balance may have moved since, and re-planning would charge a
        // different amount and record a shortfall nothing actually created.
        const transactionNo = settleKey(
          body.userId,
          body.sessionId,
          body.operationId
        );
        const settled = await getCreditByTransactionNo(transactionNo);
        if (settled) return respData(recordedPlan(settled));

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
          freeRun: body.freeRun === true,
        });

        // The reservation row carries the customer's email; a settlement row
        // must too, or the ledger reads as a decrement with no matching record
        // when it is filtered by email (which is how the admin timeline reads
        // it). Fetched once: both a charge and a shortfall marker need it.
        let userEmail: string | undefined;
        if (plan.owed > reserved) {
          const [owner] = await db()
            .select({ email: user.email })
            .from(user)
            .where(eq(user.id, body.userId))
            .limit(1);
          userEmail = owner?.email ?? undefined;
        }

        // The plan travels with the debit's metadata: that is what a replay
        // reads back, instead of pricing the run against a later balance.
        const planMetadata = JSON.stringify({
          operationId: body.operationId,
          sessionId: body.sessionId,
          watermark,
          owed: plan.owed,
          charged: plan.charged,
          shortfall: plan.shortfall,
        });

        let charged = 0;
        if (plan.charged > 0) {
          const result = await consume({
            userId: body.userId,
            userEmail,
            credits: plan.charged,
            scene: 'agent_prompt',
            description: `Agent tokens (${body.tokens})`,
            transactionNo,
            metadata: planMetadata,
          });
          // A concurrent settlement won the unique key: its plan is the
          // recorded one, so echo it rather than the plan priced here.
          if (result.duplicate) {
            const raced = await getCreditByTransactionNo(transactionNo);
            if (raced) return respData(recordedPlan(raced));
          }
          // A failed consume (a concurrent spend took the balance between the
          // read and the write) charges nothing; the shortfall below records the
          // rest. An unchecked consume is how a customer was charged for credits
          // that never left the account.
          if (result.success) charged = plan.charged;
        }

        const shortfall = Math.max(0, plan.owed - reserved - charged);
        if (shortfall > 0) {
          // Charges that moved nothing leave no ledger row. Record the plan as
          // a zero-credit settlement anyway, so a retry cannot price the same
          // operation against credits the customer topped up in between.
          if (charged === 0) {
            await recordSettlement({
              userId: body.userId,
              userEmail,
              transactionNo,
              scene: 'agent_prompt',
              description: `Agent tokens (${body.tokens})`,
              metadata: JSON.stringify({
                operationId: body.operationId,
                sessionId: body.sessionId,
                watermark,
                owed: plan.owed,
                charged,
                shortfall,
              }),
            }).catch((error: unknown) => {
              logAgentError('settle.marker_failed', error, {
                operationId: body.operationId,
              });
            });
          }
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
