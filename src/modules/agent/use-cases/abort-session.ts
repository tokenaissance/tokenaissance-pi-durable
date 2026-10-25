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
  // TODO (Step 3+):
  // 1. Validate sessionId
  // 2. Check authorization (only session owner)
  // 3. Call gateway.abort()
  // 4. Log abort event

  return gateway.abort({ sessionId, operationId });
}
