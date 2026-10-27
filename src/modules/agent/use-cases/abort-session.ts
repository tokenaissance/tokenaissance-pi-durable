/**
 * Abort Session Use Case
 *
 * Stops current generation or a specific submission.
 * If operationId is omitted, aborts the whole session.
 */

import type { SessionGateway } from '../ports';

export async function abortSession(
  gateway: SessionGateway,
  sessionId: string,
  operationId?: string
): Promise<boolean> {
  // Validation, ownership and the per-user budget are the route's job
  // (`src/routes/api/agent/sessions/$id/abort.ts`): it rate-limits the IP bucket
  // before auth, requires a session, then claims the `abort` quota against the
  // caller's own object. The gateway is built per user id, so a caller can only
  // reach their own sandbox — ownership is structural, not a check here.
  //
  // Still owed: the abort is not written to `user_event`. Every other write
  // path in the agent routes calls `recordEvent`; this one does not, so an
  // abort leaves no audit trail. Deliberately left as a separate change — it
  // needs an event type, not just a call.
  return gateway.abort({ sessionId, operationId });
}
