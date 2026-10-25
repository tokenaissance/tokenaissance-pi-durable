/**
 * Composition root for the agent API routes (Interface Adapters layer).
 *
 * The only place that knows a `SessionGateway` happens to be a Durable Object:
 * routes ask for a gateway for the signed-in user and never see bindings,
 * `idFromName`, or RPC.
 *
 * Bindings arrive through `globalThis.__CF_ENV__`, the same channel
 * `src/server.ts` uses for D1 — see the comment there.
 */

import type { Env } from '@/core/agent-runtime/env';
import type { SessionGateway } from '@/modules/agent/ports';

function workerEnv(): Env | undefined {
  return (globalThis as { __CF_ENV__?: Env }).__CF_ENV__;
}

/**
 * The user's own session object. One object per user, addressed by name, so
 * two requests for the same user always land in the same place and the object
 * id never leaves the Worker.
 */
export function sessionGatewayFor(userId: string): SessionGateway {
  const env = workerEnv();
  if (!env?.SESSION) {
    throw new Error(
      'The SESSION Durable Object binding is missing: deploy with a wrangler config that declares durable_objects (see wrangler.example.jsonc)'
    );
  }
  const id = env.SESSION.idFromName(userId);
  return env.SESSION.get(id) as unknown as SessionGateway;
}

/** True when the runtime can serve agent routes at all (Workers + bindings). */
export function agentRuntimeAvailable(): boolean {
  return !!workerEnv()?.SESSION;
}
