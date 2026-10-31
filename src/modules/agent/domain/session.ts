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
  /**
   * Tokens this conversation has spent, summed from its own assistant messages.
   *
   * Every assistant message carries the usage of the response that produced it, so
   * this is exact for any conversation, watched or not. (pi-durable's bare
   * `Harness.usage(context)` would be a SESSION total across all conversations, and
   * the `agents` wrapper does not expose it at all.)
   */
  usage?: Usage;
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
       * The model's reasoning for this response, when the provider exposes it
       * (DeepSeek's `reasoning_content`, OpenAI's `reasoning`, Anthropic thinking).
       * Kept separate from `text` so the UI can fold it away.
       */
      thinking?: string;
      /** Tokens this response cost, when the provider reported them. */
      usage?: {
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
        costUsd?: number;
      };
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
      /**
       * Images the tool returned as content blocks (`read_image`), as data URLs.
       * The model saw them; the transcript should too, instead of a note saying
       * the bytes were withheld.
       */
      images?: string[];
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
 * ToolCall: the model asking for a tool run.
 *
 * Matches pi-ai's `toolCall` content block. `id` is what pairs the request with
 * the `tool-result` entry (which carries `toolCallId`); without it the UI can
 * only show an anonymous output blob.
 */
export interface ToolCall {
  id: string;
  name: string; // 'bash', 'read', 'write', 'edit'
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
  /**
   * Reported spend in USD, when the provider tells us its prices.
   *
   * pi reports a per-model `cost` breakdown with the usage; summing it is the
   * only way to answer "what did this conversation cost" without hard-coding a
   * price table here.
   */
  costUsd?: number;
}

/**
 * A live tool call of the current round, as the host snapshot lists it.
 *
 * Declared structurally — this is pi-durable's `ToolSlot` shape, but importing
 * it here would make the Entities layer depend on the SDK.
 */
export interface ToolSlot {
  callId: string;
  name: string;
  /** The tool task, absent for a call that has not started or has no task. */
  taskId?: number;
  status: 'pending' | 'running' | 'done';
  /** Retained running output, already bounded by the host. */
  output?: string;
  droppedBytes?: number;
  droppedLines?: number;
  /** Last `details()` value published by the tool. */
  details?: unknown;
  diagnostics?: ReadonlyArray<{
    severity: 'info' | 'warn' | 'error';
    message: string;
    code?: string;
  }>;
  /** Result entry id once done; absent when the task faulted or was orphaned. */
  entry?: number;
}

/** A live compaction task: what it is for, and its next attempt when backing off. */
export interface CompactionStatus {
  taskId: number;
  reason: 'manual' | 'threshold' | 'overflow';
  /** Whether a generation waits for it. */
  blocking: boolean;
  attempt: number;
  retry?: { at: number; error: string };
}

/** A queued submission waiting for a boundary. */
export interface InboxItem {
  id: number;
  mode: 'steer' | 'followUp' | 'write';
  /** User input for a steer/follow-up. */
  content?: unknown;
  /** Entry draft for a passive write. */
  entry?: Record<string, unknown>;
}

/** Stored agent choices (`pi.agent`). */
export interface AgentSettings {
  model?: { provider: string; modelId: string };
  thinkingLevel?: string;
  extensions?: string[] | { add?: string[]; remove?: string[] };
  tools?: string[] | { remove: string[] };
  instructions?: string;
  cwd?: string;
}

/** Everything a reconnect needs; the client throws away its view and uses this. */
export interface SnapshotData {
  entries: TranscriptEntry[];
  /**
   * The run in flight, by submission id. Empty when idle.
   *
   * A reconnect rebuilds everything from this frame, so anything missing here is
   * state the client cannot recover.
   */
  run?: { inputs: string[] };
  /**
   * The in-flight generation: which attempt it is on, whether it is backing off
   * or polling, and the text and reasoning produced so far.
   */
  generation?: {
    attempt: number;
    /** Assistant text streamed so far, before the entry is committed. */
    partial?: string;
    /** Reasoning streamed so far, before the entry is committed. */
    thinking?: string;
    retry?: { at: number; error: string };
    deferred?: { pollAt: number };
  };
  /** The current tool round, in call order. */
  tools?: ToolSlot[];
  /** Live compactions and their retry backoff. */
  compactions?: CompactionStatus[];
  /** Inputs waiting for a boundary. */
  inbox?: InboxItem[];
  /** Stored agent choices: model, thinking level, tools, cwd. */
  agent?: AgentSettings;
  usage?: Usage;
}

/**
 * Why the SSE stream closed.
 *
 * `rotate`, `lag` and `host_lost` are ours and mean "reconnect". `retired` is
 * the host's own "this incarnation is gone" reason (a deploy restarts the
 * object), so it also reconnects rather than ending the page.
 */
export type StreamEndReason =
  | 'stop'
  | 'session_closed'
  | 'retired'
  | 'error'
  | 'rotate'
  | 'lag'
  | 'host_lost'
  | 'timeout';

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
      data: SnapshotData;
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
       * listener_error). `rotate`, `lag`, `host_lost` and `timeout` are ours —
       * reasons the SSE layer adds and the host never emits.
       */
      reason: StreamEndReason;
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
