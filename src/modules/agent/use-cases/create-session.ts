/**
 * Use Case: Create Session
 *
 * Layer: Use Cases
 * Dependencies: SessionGateway
 */

import type { SessionGateway } from '../ports';

/**
 * Create a new session for the current user
 */
export async function createSession(
  gateway: SessionGateway
): Promise<{ id: string }> {
  return gateway.create();
}
