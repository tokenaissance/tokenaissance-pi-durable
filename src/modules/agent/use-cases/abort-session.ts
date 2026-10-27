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
  // The audit event is the route's job, not this function's: it needs the user
  // id and `recordEvent`, and a module may not import another one. Every abort
  // therefore records `agent_run_aborted` next to the gateway call in
  // `src/routes/api/agent/sessions/$id/abort.ts`, with the boolean this returns.
  return gateway.abort({ sessionId, operationId });
}
