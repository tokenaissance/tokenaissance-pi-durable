import { createFileRoute } from '@tanstack/react-router';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import { respData, respErr } from '@/lib/resp';

async function GET({ request }: { request: Request }) {
  try {
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });
    if (!session?.user) return respErr('Unauthorized');

    const sessions = await sessionGatewayFor(session.user.id).list();
    return respData(sessions);
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Failed to list');
  }
}

async function POST({ request }: { request: Request }) {
  try {
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });
    if (!session?.user) return respErr('Unauthorized');

    const created = await sessionGatewayFor(session.user.id).create();
    return respData(created);
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Failed to create');
  }
}

export const Route = createFileRoute('/api/agent/sessions')({
  server: {
    handlers: { GET, POST },
  },
});
