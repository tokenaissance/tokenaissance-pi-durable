import { createFileRoute } from '@tanstack/react-router';
import {
  AGENT_QUOTA,
  claimUserQuota,
  limitAgentRequest,
  quotaResponse,
} from '@/server/agent/limits';
import { sessionGatewayFor } from '@/server/agent/session-gateway';

import { getAuth } from '@/core/auth';
import { deleteAccountRows } from '@/modules/account/service';
import { respData, respErr } from '@/lib/resp';

/**
 * Erase the signed-in account.
 *
 * Two halves, in this order and no other:
 *
 * 1. the agent object erases itself — each conversation's R2 prefix, then its own
 *    storage. It goes first because the prefixes are named from conversation ids
 *    that only it knows, and because a failure there must not leave a half-deleted
 *    account behind: if it refuses (a run is in progress) nothing has been deleted.
 * 2. the database rows that name the user.
 *
 * The old answer to "delete my data" was a manual `delete from user`, which removed
 * sign-in and left every transcript in the Durable Object. See
 * `docs/DATA_RETENTION.md`.
 */
async function DELETE({ request }: { request: Request }) {
  // IP bucket before auth: an unauthenticated flood must not reach the auth path.
  const ipLimited = limitAgentRequest(request, 'delete', AGENT_QUOTA.abort);
  if (ipLimited) return ipLimited;

  try {
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });
    if (!session?.user) return respErr('Unauthorized');

    const gateway = sessionGatewayFor(session.user.id);
    const quotaLimited = await claimUserQuota(
      gateway,
      request,
      'delete',
      AGENT_QUOTA.abort,
      session.user.id
    );
    if (quotaLimited) return quotaLimited;

    const purged = await gateway.purge();
    if (!purged) {
      return respErr(
        'A conversation is running. Stop it before deleting the account.'
      );
    }

    // Clear the cookie before the session row disappears, so the browser is not
    // left holding a token for an account that no longer exists.
    await getAuth()
      .api.signOut({ headers: request.headers })
      .catch(() => undefined);

    const rows = await deleteAccountRows(session.user.id);
    return respData({
      erased: true,
      user: rows.user,
      rows,
      conversations: purged.conversations,
    });
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Failed to delete');
  }
}

export const Route = createFileRoute('/api/account')({
  server: { handlers: { DELETE } },
});
