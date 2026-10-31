/**
 * Agent Domain (Entities Layer)
 *
 * Pure business models with no framework dependencies.
 * These types form the contract between use-cases and adapters.
 */

export type {
  SessionSummary,
  TranscriptEntry,
  ToolCall,
  Usage,
  StreamFrame,
  StreamEndReason,
  SnapshotData,
  ToolSlot,
  CompactionStatus,
  InboxItem,
  AgentSettings,
  SubmissionStatus,
  OperationId,
} from './session';

export { createOperationId } from './session';

export {
  applyFrame,
  applyFrames,
  emptyView,
  nextBackoff,
  shouldReconnect,
  toSnapshotFrame,
  toTranscriptEntry,
  type AgentView,
  type SnapshotSource,
} from './frames';

export {
  planSettlement,
  refundKey,
  reservationKey,
  settleKey,
  settlementPlanFromMetadata,
  type SettlementPlan,
} from './settlement';

export {
  maySpawnChild,
  subtreeTokens,
  truncateAnswer,
  SUBAGENT_ANSWER_MAX_CHARS,
  SUBAGENT_MAX_CONCURRENT,
  SUBAGENT_MAX_DEPTH,
  SUBAGENT_SCAN_MAX_PAGES,
  SUBAGENT_SCAN_PAGE_SIZE,
  SUBAGENT_TIMEOUT_MS,
  type TruncatedAnswer,
} from './subagent';

export {
  execConfigEnabled,
  execUserAllowed,
  parseExecAllowlist,
  EXEC_ALLOWLIST_KEY,
  EXEC_ENABLED_KEY,
} from './exec';

export * from './errors';
