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
 * Precedence (`agent_credits_per_prompt`, the only free switch — there is no
 * separate `agent_billing_enabled` setting for the agent):
 * 1. A configured non-negative integer is the price. `0` means free.
 * 2. Unset, empty, non-numeric, negative or fractional is a misconfiguration.
 *    It logs `billing.price_invalid` and falls back to the documented default of
 *    one credit. It never falls back to free: a typo must not turn a paid
 *    product into a free one while every health check still looks green.
 *
 * What the prompt buys: the first credit is the reservation, taken before the
 * work is queued. When the run ends, the object settles what the tokens actually
 * cost against that reservation (POST /api/agent/settle). A free prompt carries
 * `freeRun` with its settle intent, so settlement cannot charge it later. A
 * retried submit sends the same `operationId`, so the ledger's unique
 * `transaction_no` bills it once.
 */
import { logAgent, logAgentWarn } from '@/server/agent/telemetry';

import { reservationKey } from '@/modules/agent/domain';
import { getAllConfigs } from '@/modules/config/service';
import { consume, getBalance } from '@/modules/credits/service';

/** The documented price when `agent_credits_per_prompt` is not usable. */
export const DEFAULT_CREDITS_PER_PROMPT = 1;

export interface PromptPrice {
  /**
   * Credits a prompt costs. `0` only when the price is explicitly configured
   * as `0`; a broken configuration charges the default instead.
   */
  credits: number;
  /** True only for an explicit configured `0`. */
  free: boolean;
}

export interface ChargeResult {
  ok: boolean;
  /** Credits taken (0 when the prompt is free by configuration). */
  credits: number;
  /**
   * Credits this run may count against settlement: what the prompt charged
   * (0 when the prompt was free or the balance was short).
   */
  reserved: number;
  /**
   * True when this call wrote the debit. A retry finds the earlier row and
   * reports `false`, so the route must not refund a charge it did not create.
   */
  created: boolean;
  /**
   * True when the price is explicitly `0`. The route forwards it to the session
   * object so a late or replayed settlement cannot charge a free run.
   */
  free: boolean;
  balance?: number;
}

/**
 * Resolve the configured price, with the precedence documented at the top of
 * this file. Pure: the caller reads the config, this only judges it.
 */
export function promptPriceFromConfig(
  configured: string | undefined
): PromptPrice {
  const text = configured?.trim();
  if (text) {
    const value = Number(text);
    if (Number.isInteger(value) && value >= 0) {
      return { credits: value, free: value === 0 };
    }
  }

  // Not a usable price (unset, blank, `abc`, `-1`, `1.5`, …). Charge the
  // default and make the misconfiguration visible: free is never a fallback.
  logAgentWarn('billing.price_invalid', {
    configured: configured ?? '',
    fallback: DEFAULT_CREDITS_PER_PROMPT,
  });
  return { credits: DEFAULT_CREDITS_PER_PROMPT, free: false };
}

async function promptPrice(): Promise<PromptPrice> {
  const configs = (await getAllConfigs().catch(() => ({}))) as Record<
    string,
    string | undefined
  >;
  return promptPriceFromConfig(configs.agent_credits_per_prompt);
}

/**
 * Take the prompt's credits before the work is queued.
 *
 * Returns `ok: false` only when billing is on and the balance is short, so the
 * route can answer 402 instead of starting a run nobody paid for. `free` is
 * true only for an explicit configured `0`, and is carried through settlement.
 */
export async function chargeAgentPrompt(input: {
  userId: string;
  userEmail?: string;
  operationId: string;
}): Promise<ChargeResult> {
  const price = await promptPrice();
  if (price.free)
    return { ok: true, credits: 0, reserved: 0, created: false, free: true };
  const perPrompt = price.credits;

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
    return {
      ok: false,
      credits: perPrompt,
      reserved: 0,
      created: false,
      free: false,
    };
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
    free: false,
  };
}
