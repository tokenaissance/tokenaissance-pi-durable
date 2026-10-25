/**
 * Use Case: List Sessions
 *
 * Layer: Use Cases
 * Dependencies: SessionSummary, SessionGateway
 */

import type { SessionSummary } from '../domain';
import type { SessionGateway } from '../ports';

/**
 * Get all sessions for the current user
 *
 * Minimal business logic: just delegate to gateway.
 * Exists as a use-case for consistency and future extension (filters, sorting).
 */
export async function listSessions(
  gateway: SessionGateway
): Promise<SessionSummary[]> {
  return gateway.list();
}
