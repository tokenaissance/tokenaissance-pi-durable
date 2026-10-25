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
  SubmissionStatus,
  OperationId,
} from './session';

export { createOperationId } from './session';
