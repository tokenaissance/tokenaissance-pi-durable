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
export * from './errors';
