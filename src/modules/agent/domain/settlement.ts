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
 */

export interface SettlementPlan {
  /** Credits the run cost at the configured rate (minimum one). */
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
}): SettlementPlan {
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
