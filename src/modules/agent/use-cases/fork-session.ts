/**
 * Fork Session Use Case
 *
 * Layer: Use Cases
 * Dependencies: Only domain + ports
 */

import type { SessionGateway } from '../ports';

export async function forkSession(
  gateway: SessionGateway,
  fromSessionId: string
): Promise<{ id: string }> {
  if (!fromSessionId?.trim()) {
    throw new Error('Source session ID required');
  }

  return gateway.fork(fromSessionId);
}
