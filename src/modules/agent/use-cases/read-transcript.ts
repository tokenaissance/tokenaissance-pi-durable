/**
 * Read Transcript Use Case
 *
 * Layer: Use Cases
 * Dependencies: Only domain + ports
 */

import type { TranscriptEntry } from '../domain';
import type { SessionGateway } from '../ports';

export async function readTranscript(
  gateway: SessionGateway,
  sessionId: string
): Promise<TranscriptEntry[]> {
  if (!sessionId?.trim()) {
    throw new Error('Session ID required');
  }

  return gateway.messages(sessionId);
}
