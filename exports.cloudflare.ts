/**
 * Cloudflare Durable Object exports for Nitro preset: cloudflare_module
 *
 * Layer: Frameworks & Drivers
 * Responsibility: Expose DO classes for Cloudflare Workers registration
 *
 * Why this file:
 * - Nitro's cloudflare_module preset auto-detects exports.cloudflare.ts
 * - Keeps DO class definitions separate from src/server.ts (preserves paraglideMiddleware)
 * - Creates a clear boundary between request handler and DO lifecycle
 */

export { AgentSession } from './src/core/agent-runtime/agent-session';
export { ConversationWorkspace } from './src/core/agent-runtime/workspace';
export { Sandbox } from './src/core/agent-runtime/sandbox';
export { ExecEgressGateway } from './src/core/agent-runtime/egress-gateway';
