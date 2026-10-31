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
 * Use-cases depend on these interfaces only, not implementations.
 */

export type { QuotaKind, SessionGateway } from './session-gateway';
export type { SettleIntent, SettlePort, SettleResult } from './settle';
