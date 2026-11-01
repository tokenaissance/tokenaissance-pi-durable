/**
 * SessionGateway Port (Interface Adapters Layer → Frameworks Layer)
 *
 * Clean Architecture: Port defining the boundary to external RPC (DO/PiHarness).
 *
 * Why a port?
 * - Callers (routes, composition root) don't know about Cloudflare, DO,
 *   PiHarness, or RPC mechanics
 * - Testable: mock this interface for unit tests
 * - Replaceable: develop with local in-memory impl, deploy with RPC
 * - Single Responsibility: all session state management behind this contract
 *
 * From DESIGN.md §4.2 (PiHarness API face):
 * - submit() → RPC to AgentSession DO, returns PiReceipt
 * - watch() → SSE stream of events
 * - messages() → current transcript
 * - All ops are idempotent via operationId
 */

import type { SessionSummary, StreamFrame, TranscriptEntry } from '../domain';

/**
 * The per-user budget buckets a caller may claim.
 *
 * Closed on purpose: the adapter uses the value as a storage key, and the
 * request layer maps it to an interval. An arbitrary string would compile
 * everywhere and silently open an unmetered bucket.
 */
export type QuotaKind = 'create' | 'submit' | 'watch' | 'abort' | 'delete';

export interface SessionGateway {
  /**
   * Claim one unit of a per-user budget.
   *
   * Counted inside the Durable Object, which is the only place that is one-per-user
   * across isolates. The route-level limiter is an in-isolate map and does not
   * survive a burst that Cloudflare spreads over several instances.
   *
   * `allowed: false` carries the seconds to wait, for the `retry-after` header.
   */
  claimQuota(
    kind: QuotaKind,
    intervalMs: number
  ): Promise<{ allowed: boolean; retryAfterSeconds?: number }>;

  /**
   * List all sessions for the current user
   */
  list(): Promise<SessionSummary[]>;

  /**
   * Archive a conversation: it leaves the list and can no longer be resumed.
   *
   * Returns false when the conversation was not there to begin with.
   */
  remove(sessionId: string): Promise<boolean>;

  /**
   * Erase everything this account's agent object holds.
   *
   * `remove` is an archive — it marks a conversation deleted and keeps the
   * transcript. This is the other thing: it deletes each conversation's R2 prefix
   * and then clears the object's storage, so pi's tables are gone rather than
   * hidden. Refused (`false`) while a conversation is mid-run.
   */
  purge(): Promise<{ conversations: number } | false>;

  /**
   * Create a new session
   */
  create(): Promise<{ id: string }>;

  /**
   * Fork a session from an existing one (new conversation from checkpoint)
   */
  fork(fromId: string): Promise<{ id: string }>;

  /**
   * Submit a prompt (user message)
   *
   * Idempotent via operationId.
   * Returns immediately; use watch() for streaming response.
   *
   * From DESIGN.md §3:
   * - sessionId: target session
   * - text: user message
   * - operationId: retry key + tracking across reconnects
   * - whenBusy: if agent is already running, queue ('followUp') or join ('steer')
   * - reserved: credits the prompt already took, which settlement subtracts
   *   (optional so a rolling deploy keeps an older object callable)
   * - freeRun: the prompt was free by configuration, so settlement must never
   *   charge its tokens (optional for the same rolling-deploy reason)
   * - exec: the request path's code-execution gate for this user; absent means
   *   off, so an older Worker calling a newer object cannot open the tool
   * - cpuMs: the deployment's default CPU budget for exec (`agent_exec_cpu_ms`,
   *   already clamped by the request path); absent means the built-in 2000, and
   *   the object clamps it again. The model's own cpuMs still wins in the tool.
   */
  submit(input: {
    sessionId: string;
    text: string;
    operationId: string;
    whenBusy?: 'followUp' | 'steer';
    reserved?: number;
    freeRun?: boolean;
    exec?: boolean;
    cpuMs?: number;
  }): Promise<{ accepted: boolean; operationId: string }>;

  /**
   * Steer an in-flight run (inject message mid-generation)
   *
   * DESIGN.md §4.2: alternative to submit when already running
   */
  steer(input: {
    sessionId: string;
    text: string;
    operationId: string;
  }): Promise<{ accepted: boolean }>;

  /**
   * Abort a submission or entire session
   *
   * If operationId is not provided, abort all pending submissions.
   */
  abort(input: { sessionId: string; operationId?: string }): Promise<boolean>;

  /**
   * Get transcript entries written since last reset
   */
  messages(sessionId: string): Promise<TranscriptEntry[]>;

  /**
   * Get list of unresolved submissions (awaiting user follow-up)
   */
  pending(sessionId: string): Promise<{ operationId: string }[]>;

  /**
   * Reset session to new conversation (optionally with handoff prompt)
   *
   * Refused for an archived conversation, like `submit`.
   */
  reset(sessionId: string, handoff?: string): Promise<void>;

  /**
   * Switch model for the session
   *
   * Refused for an archived conversation, like `submit`.
   */
  setModel(
    sessionId: string,
    model: { provider: string; id: string }
  ): Promise<void>;

  /**
   * Stream session events
   *
   * Only source of stream frames for client SSE.
   * Adapter (SSE route) converts to HTTP 200 + text/event-stream.
   *
   * A byte stream, not a stream of frame objects: this call crosses a Durable
   * Object RPC boundary, and RPC can only stream bytes. The frames therefore
   * arrive already encoded as SSE text, which is exactly what the route pipes
   * and what the browser parses. (Returning `ReadableStream<StreamFrame>`
   * compiles fine and fails at runtime with "Draining read encountered a value
   * that cannot be converted to bytes".) Cancelling stops the host listener.
   *
   * DESIGN.md §8.2:
   * - First frame: snapshot (full state)
   * - Subsequent: batches (incremental)
   * - Final: end frame with reason
   */
  watch(sessionId: string): Promise<ReadableStream<Uint8Array>>;
  /**
   * Which build this object is actually executing.
   *
   * A Durable Object keeps running the script it was created with until it is
   * evicted, so after a deploy some objects are still on the previous version — and
   * a half-migrated object behaves differently from its sibling. Comparing this with
   * the Worker's own version id turns "am I being served by old code?" into a query.
   */
  runtime(): Promise<{ version: string }>;
}
