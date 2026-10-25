/**
 * Domain Layer - Entities (Pure TS, no external dependencies)
 *
 * Layer: Entities (innermost)
 * These types represent core business concepts:
 * - SessionSummary: active session metadata
 * - TranscriptEntry: immutable conversation history
 * - ToolCall: function invocation request
 * - Usage: token consumption tracking
 * - StreamFrame: SSE frame type union
 *
 * ✓ No imports from external packages
 * ✓ No imports from frameworks (Cloudflare, React, TanStack)
 * ✓ No imports from Use Cases or Interface Adapters
 */

/**
 * Active session summary
 * Used in list() and transcript queries
 */
export interface SessionSummary {
  id: string;
  userId: string;
  model: { provider: string; id: string };
  createdAt: number;
  updatedAt: number;
}

/**
 * Immutable transcript entry
 * Each entry represents a single turn or tool result
 */
export interface TranscriptEntry {
  id: string;
  type: 'user' | 'assistant' | 'tool-result' | 'system';
  content: string;
  timestamp: number;
}

/**
 * Tool call request (from model)
 * Used in generation task's toolCalls array
 */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/**
 * Token usage tracking
 * From pi-durable usage document
 */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/**
 * SSE streaming frame (from DESIGN.md §8.2)
 * - snapshot: full state rebuild
 * - batch: incremental events
 * - end: stream termination
 */
export interface StreamFrame {
  type: 'snapshot' | 'batch' | 'end';
  data: unknown;
}
