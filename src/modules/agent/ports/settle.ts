/**
 * SettlePort (Entities Layer)
 *
 * Clean Architecture: the boundary the runtime crosses to charge the tokens a
 * finished run actually spent. The Durable Object cannot write the credit
 * tables — modules own them — so the request path is asked to; the intent is
 * the object's own accounting, not a client request that could pay nothing.
 *
 * Why a port?
 * - The entities and the request path stay free of `fetch`, service bindings
 *   and Cloudflare types; the adapter lives in `src/core/agent-runtime/`.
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

/**
 * What posting one intent achieved.
 *
 * A boolean collapsed three outcomes into two, so the drainer could not tell
 * "the transport failed, try again" from "the server will never take this".
 * The failure modes stay apart on purpose:
 * - `retryable: true` — transport failure, a 5xx, or a 408/429: the same
 *   intent may be accepted later, so the caller keeps it and the drainer
 *   retries.
 * - `retryable: false` — the server refused this intent (any other 4xx):
 *   posting it again cannot change the answer, so it is logged and dropped
 *   instead of occupying the retry queue until the deadline.
 */
export type SettleResult =
  | { ok: true }
  | { ok: false; retryable: boolean; reason: string };

export interface SettlePort {
  /**
   * Post one intent. Resolves `{ ok: true }` only when the request was
   * accepted; a failure says whether it may succeed on a retry, and why it
   * failed. Never throws.
   */
  post(intent: SettleIntent): Promise<SettleResult>;
}
