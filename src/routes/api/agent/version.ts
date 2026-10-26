import { createFileRoute } from '@tanstack/react-router';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import type { Env } from '@/core/agent-runtime/env';
import { getAuth } from '@/core/auth';
import { respData, respErr } from '@/lib/resp';

/**
 * Is this user's agent object running the deployed build?
 *
 * A Durable Object executes the script it was created with until it is evicted, so
 * right after a deploy an account can still be served by the previous version — which
 * looks exactly like a bug in the change being deployed (it happened three times while
 * building the sandbox layer). Comparing the two ids answers it in one request.
 */
async function GET({ request }: { request: Request }) {
  try {
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });
    if (!session?.user) return respErr('Unauthorized');

    const env = (globalThis as { __CF_ENV__?: Env }).__CF_ENV__;
    const worker = env?.CF_VERSION_METADATA?.id ?? 'unknown';
    const agent = await sessionGatewayFor(session.user.id).runtime();

    return respData({
      worker,
      agent: agent.version,
      // `false` means this object predates the running Worker: wait for it to be
      // evicted, or verify with a new account.
      current: worker !== 'unknown' && worker === agent.version,
    });
  } catch (error) {
    return respErr(
      error instanceof Error ? error.message : 'Failed to read versions'
    );
  }
}

export const Route = createFileRoute('/api/agent/version')({
  server: { handlers: { GET } },
});
