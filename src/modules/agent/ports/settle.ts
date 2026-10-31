/**
 * SettlePort (Entities Layer)
 *
 * Clean Architecture: the boundary the runtime crosses to charge the tokens a
 * finished run actually spent. The Durable Object cannot write the credit
 * tables — modules own them — so the request path is asked to; the intent is
 * the object's own accounting, not a client request that could pay nothing.
 *
 * Why a port?
 * - The entities and use-cases stay free of `fetch`, service bindings and
 *   Cloudflare types; the adapter lives in `src/core/agent-runtime/`.
 * - Testable: the counting fake the settlement tests use implements this.
 * - The intent is also the durable record of a settlement that has not been
 *   accepted yet, so it must be JSON — plain fields only.
 *
 * Idempotency is carried by `operationId`: the ledger's unique
 * `transaction_no` is the claim, so a replayed intent debits once.
 */

export interface SettleIntent {
  userId: string;
  sessionId: string;
  operationId: string;
  /** Tokens this settlement covers (the delta since the last accepted one). */
  tokens: number;
  /** The conversation's total token count at this intent. */
  watermark: number;
  /** Credits already reserved for this run at submit time. */
  reserved: number;
  /**
   * True when the prompt was free by configuration. Settlement must then owe
   * nothing at any token count: the flag travels with the intent so a late or
   * replayed settlement cannot charge a free run. Optional for intents written
   * by an older object during a rolling deploy; absent means not free.
   */
  freeRun?: boolean;
}

export interface SettlePort {
  /**
   * Post one intent. Resolves `true` only when the request was accepted, so
   * the caller can keep the intent and retry; it never throws.
   */
  post(intent: SettleIntent): Promise<boolean>;
}
