/**
 * Agent Use Cases Layer
 *
 * Layer: Use Cases (application business logic)
 * Dependencies: only domain + ports (no frameworks, no external SDKs)
 * Pattern: Pure functions receiving ports via dependency injection
 *
 * Contract: Never import @cloudflare/workers, agents, pi-durable, or DO classes.
 * Those belong in the Frameworks & Drivers layer.
 *
 * Status: nothing here has a caller. Every agent route talks to
 * `server/agent/session-gateway` directly, so these six functions are the seam
 * the layer was designed around, not the path a request takes. `domain/` and
 * `ports/` are live (imported by `core/agent-runtime` and `server/agent`);
 * only this directory is not. Either route the write paths through it or delete
 * it — leaving it unmarked is what made `abort-session.ts` describe a caller it
 * does not have.
 */

export * from './submit-prompt';
export * from './abort-session';
export * from './list-sessions';
export * from './fork-session';
export * from './read-transcript';
