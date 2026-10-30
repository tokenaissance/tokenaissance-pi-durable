/**
 * Credits charged per agent prompt.
 *
 * Layer: Interface Adapters.
 *
 * The product is sold to external customers, so billing is on by default: one
 * prompt costs one credit (`agent_credits_per_prompt`, admin → Settings → Users →
 * Credits). An administrator can raise the price, and setting it to `0` makes the
 * agent free — the latter is an explicit choice, not the fallback.
 *
 * What the prompt buys: the first credit is the reservation, taken before the
 * work is queued. When the run ends, the object settles what the tokens actually
 * cost against that reservation (POST /api/agent/settle). A retried submit sends
 * the same `operationId`, so the ledger's unique `transaction_no` bills it once.
 */
import { logAgent } from '@/server/agent/telemetry';

import { reservationKey } from '@/modules/agent/domain';
import { getAllConfigs } from '@/modules/config/service';
import { consume, getBalance } from '@/modules/credits/service';

export interface ChargeResult {
  ok: boolean;
  /** Credits taken (0 when billing is off). */
  credits: number;
  /**
   * Credits this run may count against settlement: what the prompt charged
   * (0 when billing is off or the balance was short).
   */
  reserved: number;
  /**
   * True when this call wrote the debit. A retry finds the earlier row and
   * reports `false`, so the route must not refund a charge it did not create.
   */
  created: boolean;
  balance?: number;
}

async function creditsPerPrompt(): Promise<number> {
  const configs = (await getAllConfigs().catch(() => ({}))) as Record<
    string,
    string | undefined
  >;
  // Unset means the product default, one credit per prompt.
  const configured = configs.agent_credits_per_prompt;
  if (configured === undefined) return 1;
  const raw = Number.parseInt(String(configured));
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/**
 * Take the prompt's credits before the work is queued.
 *
 * Returns `ok: false` only when billing is on and the balance is short, so the
 * route can answer 402 instead of starting a run nobody paid for.
 */
export async function chargeAgentPrompt(input: {
  userId: string;
  userEmail?: string;
  operationId: string;
}): Promise<ChargeResult> {
  const perPrompt = await creditsPerPrompt();
  if (perPrompt === 0)
    return { ok: true, credits: 0, reserved: 0, created: false };

  const result = await consume({
    userId: input.userId,
    userEmail: input.userEmail,
    credits: perPrompt,
    scene: 'agent_prompt',
    description: 'Agent prompt',
    // The operation id makes a retried submit bill once; the user scopes it so a
    // client-chosen id cannot collide with another tenant's.
    transactionNo: reservationKey(input.userId, input.operationId),
    metadata: JSON.stringify({ operationId: input.operationId }),
  });

  if (!result.success) {
    logAgent('billing.insufficient', {
      userId: input.userId,
      credits: perPrompt,
      balance: await getBalance(input.userId).catch(() => -1),
    });
    return { ok: false, credits: perPrompt, reserved: 0, created: false };
  }

  logAgent('billing.charged', {
    userId: input.userId,
    credits: perPrompt,
    duplicate: result.duplicate === true,
  });
  return {
    ok: true,
    credits: perPrompt,
    reserved: perPrompt,
    created: result.duplicate !== true,
  };
}
