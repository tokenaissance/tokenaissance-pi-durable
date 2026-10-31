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
import { SubagentConversationError } from '@/modules/agent/domain';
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

/**
 * Whether a conversation id belongs to this user.
 *
 * A conversation id is a small per-user integer (pi numbers sessions per store), so
 * a foreign id is not distinguishable by shape from the caller's own. The user's
 * session object is the authority — it holds only that user's conversations — so
 * "exists in this object" and "belongs to this user" are the same question.
 *
 * The probe is `messages()` rather than `list()` on purpose: `list()` folds every
 * conversation's transcript to build summaries, and this runs for every workspace
 * listing *and every inline image* the transcript renders. One conversation's read
 * finds an unknown id just as well: the harness throws `Unknown pi session` (or
 * `Invalid pi session` for a non-numeric id), and anything else is a real failure,
 * not a 404. `list()` would also hide archived conversations; those still belong
 * to the caller, and removing one disposes the container and its R2 prefix, so
 * there is nothing left to serve.
 */
export async function conversationBelongsTo(
  userId: string,
  sessionId: string
): Promise<boolean> {
  return conversationIn(sessionGatewayFor(userId), sessionId);
}

/**
 * The probe itself, over the one gateway method it needs.
 *
 * Split out so the "unknown is 404, a dead object is 500" distinction is testable
 * without a Durable Object — getting it backwards would either hide an outage as a
 * missing conversation or turn a foreign id into a 500.
 */
export async function conversationIn(
  gateway: Pick<SessionGateway, 'messages'>,
  sessionId: string
): Promise<boolean> {
  try {
    await gateway.messages(sessionId);
    return true;
  } catch (error) {
    // A subagent's conversation is real to pi but not one of the user's; it
    // answers like an unknown id so its existence is not discoverable. The
    // class check comes first: its message is deliberately not one of pi's.
    if (error instanceof SubagentConversationError) return false;
    if (/Unknown pi session|Invalid pi session/i.test(String(error))) {
      return false;
    }
    throw error;
  }
}
