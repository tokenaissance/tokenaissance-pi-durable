/**
 * Agent Domain: Constants & Invariants
 *
 * Layer: Entities
 * Immutable business rules independent of implementation
 *
 * Source: DESIGN.md §6 (5 states) + §7 (failure matrix)
 */

/**
 * Session submission states
 * (DESIGN.md §6.1: pending → running → waiting → running → completing → terminal)
 */
export const SUBMISSION_STATES = {
  /** Waiting to be placed onto a session */
  QUEUED: 'queued' as const,
  /** Placed in queue, ready to run */
  PLACED: 'placed' as const,
  /** Currently executing */
  RUNNING: 'running' as const,
  /** Waiting for child tasks (tools, compaction) */
  WAITING: 'waiting' as const,
  /** Completed successfully */
  COMPLETED: 'completed' as const,
  /** Failed or aborted */
  FAILED: 'failed' as const,
} as const;

export type SubmissionState =
  (typeof SUBMISSION_STATES)[keyof typeof SUBMISSION_STATES];

/**
 * Tool execution states
 */
export const TOOL_STATES = {
  PENDING: 'pending' as const,
  RUNNING: 'running' as const,
  COMPLETED: 'completed' as const,
  FAILED: 'failed' as const,
} as const;

export type ToolState = (typeof TOOL_STATES)[keyof typeof TOOL_STATES];

/**
 * SSE stream termination reasons
 * (DESIGN.md §8.3: end frame reasons)
 */
export const STREAM_END_REASONS = {
  /** Normal completion */
  STOP: 'stop' as const,
  /** Error occurred */
  ERROR: 'error' as const,
  /** Timeout (client or server) */
  TIMEOUT: 'timeout' as const,
  /** Event overflow (snapshot replacement) */
  ROTATE: 'rotate' as const,
  /** Lag catching up */
  LAG: 'lag' as const,
} as const;

export type StreamEndReason =
  (typeof STREAM_END_REASONS)[keyof typeof STREAM_END_REASONS];

/**
 * Tool names (from DESIGN.md §8.1 and sandbox contract)
 */
export const TOOL_NAMES = {
  BASH: 'bash' as const,
  READ: 'read' as const,
  WRITE: 'write' as const,
  EDIT: 'edit' as const,
} as const;

export type ToolName = (typeof TOOL_NAMES)[keyof typeof TOOL_NAMES];

/**
 * Idempotency guardrails
 * Max batch size, timeout windows, etc.
 */
export const LIMITS = {
  /** Max events per batch before snapshot replacement */
  MAX_BATCH_EVENTS: 100,
  /** Max transcript entries before compaction */
  MAX_TRANSCRIPT_ENTRIES: 10000,
  /** Tool execution timeout (ms) */
  TOOL_TIMEOUT_MS: 30000,
  /** Server function wait timeout (ms) */
  WAIT_TIMEOUT_MS: 600000, // 10 minutes
} as const;
