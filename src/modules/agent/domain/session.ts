/**
 * Agent Domain Models
 *
 * Layer: Entities (innermost, framework-independent)
 * Rule: No external dependencies, pure TypeScript
 *
 * These are the core abstractions that live independently of:
 * - Cloudflare Workers
 * - PiHarness
 * - pi-durable
 * - TanStack
 *
 * Any changes to these types ripple outward through ports → adapters → frameworks.
 */

/**
 * SessionSummary: What the user sees in the session list
 *
 * Minimal data to display sessions (id, title, last activity)
 * without loading the full transcript.
 */
export interface SessionSummary {
  id: string;
  title: string;
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
  messageCount: number;
}

/**
 * TranscriptEntry: Single line in conversation history
 *
 * Immutable once written. kind determines the shape:
 * - user: user message (text)
 * - assistant: model response (text, toolCalls)
 * - tool-result: tool output (toolCallId, result/error)
 * - system: context reset
 * - reset: session reset with handoff
 */
export type TranscriptEntry =
  | {
      kind: 'user';
      timestamp: string;
      text: string;
    }
  | {
      kind: 'assistant';
      timestamp: string;
      text: string;
      toolCalls?: ToolCall[];
      /**
       * Set when the host ended the generation in error (bad credentials, a
       * provider outage, an aborted run). Without it a failed turn renders as
       * an empty bubble.
       */
      error?: string;
    }
  | {
      kind: 'tool-result';
      timestamp: string;
      toolCallId: string;
      result: string;
    }
  | {
      kind: 'system';
      timestamp: string;
      message: string;
    }
  | {
      kind: 'reset';
      timestamp: string;
      handoff?: string;
    };

/**
 * ToolCall: Model requests tool execution
 *
 * Fields match pi-durable model response format (DESIGN.md §8.2).
 * operationId used for idempotent retry.
 */
export interface ToolCall {
  operationId: string; // Idempotent key
  toolName: string; // 'bash', 'read', 'write'
  arguments: Record<string, unknown>;
}

/**
 * Usage: Token counts for a submission
 *
 * Tracks input/output tokens, used for billing and analytics.
 */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/**
 * StreamFrame: What client receives via SSE
 *
 * Maps 1:1 to AgentEventStream frames (DESIGN.md §8.2):
 * - snapshot: full state reset (when client reconnects)
 * - batch: incremental updates
 * - end: stream closure with reason
 */
export type StreamFrame =
  | {
      kind: 'snapshot';
      data: {
        entries: TranscriptEntry[];
        /**
         * The run in flight, by submission id. Empty when idle.
         *
         * A reconnect rebuilds everything from this frame, so anything missing
         * here is state the client cannot recover: the drawing lists
         * `entries / run / usage / partial`, and all four are filled.
         */
        run?: { inputs: string[] };
        /**
         * The in-flight generation: which attempt it is on, whether it is
         * backing off or polling, and the assistant text produced so far.
         */
        generation?: {
          attempt: number;
          /** Assistant text streamed so far, before the entry is committed. */
          partial?: string;
          retry?: { at: number; error: string };
          deferred?: { pollAt: number };
        };
        usage?: Usage;
      };
    }
  | {
      kind: 'batch';
      data: Array<{
        /**
         * The host's own AgentEvent discriminator, passed through unchanged.
         * Only the ones the reducer acts on are listed; anything else is
         * carried for the UI to ignore.
         */
        type:
          | 'message_start'
          | 'message_update'
          | 'tool_execution_start'
          | 'tool_execution_end'
          | 'entry_appended'
          | 'submission'
          | 'run_start'
          | 'run_end'
          | 'turn_start'
          | 'turn_end'
          | (string & {});
        payload: unknown;
      }>;
    }
  | {
      kind: 'end';
      /**
       * `stop` / `session_closed` / `retired` / `error` mirror the host's
       * `WatchEnd.reason` (stopped, cancelled, session_closed, retired,
       * listener_error). `rotate`, `lag` and `timeout` are ours — reasons the
       * SSE layer adds and the host never emits.
       */
      reason:
        | 'stop'
        | 'session_closed'
        | 'retired'
        | 'error'
        | 'rotate'
        | 'lag'
        | 'timeout';
    };

/**
 * SubmissionStatus: State of a pending user input
 *
 * Tracks lifecycle: queued → placed → processing → done.
 *
 * From DESIGN.md §7 (Failure & Recovery):
 * - queued: submitted, waiting for DO to accept
 * - placed: DO acknowledged, run started
 * - done: settled (answer | error)
 * - unanswered: placed but no result yet (after DO restart)
 */
export type SubmissionStatus = 'queued' | 'placed' | 'done' | 'unanswered';

/**
 * OperationId: Idempotency key for submissions
 *
 * Generated client-side, used to:
 * - Deduplicate retries (same operationId = same request)
 * - Track state across reconnects
 * - Ensure exactly-once semantics in DO
 */
export type OperationId = string & { readonly __brand: 'OperationId' };

export function createOperationId(id: string): OperationId {
  return id as OperationId;
}
