/**
 * Agent Module (Clean Architecture)
 *
 * Public API:
 * - Domain entities: SessionSummary, TranscriptEntry, etc.
 * - Ports: SessionGateway (interfaces only)
 * - Use cases: submitPrompt, listSessions, etc.
 *
 * Implementation details (DO classes) NOT exported:
 * - AgentSession, Sandbox live in src/core/agent-runtime
 * - Dependency flow: use-cases → ports ← agent-runtime
 */

// Domain (entities) — the only vocabulary the layers above share
export type {
  SessionSummary,
  TranscriptEntry,
  ToolCall,
  Usage,
  StreamFrame,
  SubmissionStatus,
  OperationId,
} from './domain';

export { createOperationId } from './domain';

// Ports (interfaces)
export type { SessionGateway } from './ports';

// Use cases (application logic)
export {
  submitPrompt,
  abortSession,
  listSessions,
  forkSession,
  readTranscript,
} from './use-cases';
