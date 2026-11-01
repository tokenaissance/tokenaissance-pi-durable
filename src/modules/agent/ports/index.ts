/**
 * Agent Ports (Interface Adapters Boundary)
 *
 * Clean Architecture ports define contracts to:
 * - External systems (DO, PiHarness, Sandbox)
 * - State management (SessionGateway)
 *
 * Tool execution has no port here on purpose: pi already defines one
 * (`ExecutionEnv` = FileSystem & Shell) and injects it through
 * `HarnessOptions.env`. A second, hand-rolled abstraction would only duplicate
 * it; the container-backed implementation lives in
 * `src/core/agent-runtime/sandbox-env.ts`.
 *
 * Callers and implementations meet at these interfaces only: the routes ask
 * for a `SessionGateway`, and `src/core/agent-runtime/` provides one, without
 * either side importing the other.
 */

export type { QuotaKind, SessionGateway } from './session-gateway';
export type { SettleIntent, SettlePort, SettleResult } from './settle';
