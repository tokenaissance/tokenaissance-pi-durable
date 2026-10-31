/**
 * Settlement arithmetic (Entities Layer).
 *
 * Pure functions only: no database, no SDK, no clock. The route supplies the
 * rate and the balance; the object supplies the tokens and the reservation.
 *
 * A prompt reserves one credit at submit time. When its run ends, settlement
 * prices the tokens it spent and takes the difference — never the whole bill —
 * and never more than the customer actually has. The remainder is a shortfall,
 * recorded as an event rather than driving the balance negative: the answer
 * has already been given.
 *
 * A prompt that was free by configuration (`agent_credits_per_prompt` is
 * explicitly `0`) owes nothing at any token count. `freeRun` is the decision
 * made when the prompt was charged, not a re-read of today's config: it travels
 * with the intent, so a late or replayed settlement agrees with the prompt.
 */

export interface SettlementPlan {
  /** Credits the run cost at the configured rate (minimum one; zero if free). */
  owed: number;
  /** Credits to take now: what the reservation did not cover. */
  charged: number;
  /** Credits the balance could not cover. */
  shortfall: number;
}

export function planSettlement(input: {
  tokens: number;
  rate: number;
  reserved: number;
  balance: number;
  /** True when the prompt was free by configuration: nothing is ever owed. */
  freeRun?: boolean;
}): SettlementPlan {
  if (input.freeRun === true) {
    return { owed: 0, charged: 0, shortfall: 0 };
  }

  // Rounded up: a 1-token answer still costs the minimum, and 1,001 tokens
  // cost two credits rather than one.
  const owed = Math.max(1, Math.ceil((input.tokens * input.rate) / 1000));
  const reserved = Math.max(0, input.reserved);
  const balance = Math.max(0, input.balance);
  const charged = Math.min(Math.max(0, owed - reserved), balance);
  const shortfall = Math.max(0, owed - reserved - charged);
  return { owed, charged, shortfall };
}

/**
 * Read back the plan a settlement recorded in its ledger row.
 *
 * `settleKey` is the claim: if the row exists, the run was already priced, and
 * the plan in `metadata` is the only answer a replay may give. Pricing again
 * against the live balance would charge a different amount for the same
 * operation (and record a shortfall the first settlement never saw).
 *
 * Returns null for a row written before the plan was persisted, or for
 * metadata that is not a plan; the caller must then echo the row rather than
 * re-price it.
 */
export function settlementPlanFromMetadata(
  raw: string | null | undefined
): SettlementPlan | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const fields = [parsed.owed, parsed.charged, parsed.shortfall];
    if (
      !fields.every(
        (value) =>
          typeof value === 'number' && Number.isFinite(value) && value >= 0
      )
    ) {
      return null;
    }
    return {
      owed: parsed.owed as number,
      charged: parsed.charged as number,
      shortfall: parsed.shortfall as number,
    };
  } catch {
    return null;
  }
}

/**
 * The ledger key for one settlement.
 *
 * Stable across retries and replays: a second POST for the same operation finds
 * the existing `transaction_no` and is a no-op instead of a second debit.
 *
 * Scoped by user **and** session because `operationId` is client-chosen. A bare
 * `agent_settle:<op>` lets one tenant's id collide with another's, and the unique
 * `transaction_no` would then report the second attempt as a duplicate — a free run
 * for whoever guessed the id.
 */
export function settleKey(
  userId: string,
  sessionId: string,
  operationId: string
): string {
  return `agent_settle:${userId}:${sessionId}:${operationId}`;
}

/** The reservation key for one prompt: same scoping rule as `settleKey`. */
export function reservationKey(userId: string, operationId: string): string {
  return `agent_prompt:${userId}:${operationId}`;
}

/** The refund key for a reservation that never became a run. */
export function refundKey(userId: string, operationId: string): string {
  return `agent_refund:${userId}:${operationId}`;
}
