/**
 * Use Case: Submit Prompt
 *
 * Layer: Use Cases (business logic)
 * Dependencies: Only domain types + SessionGateway port
 * Rule: No Cloudflare, DO, or PiHarness imports
 *
 * Business rules:
 * - Generate operationId if not provided
 * - Validate session exists
 * - Idempotent: same operationId = same result
 * - Return immediately; client watches SSE for response
 */

import { createOperationId, type OperationId } from '../domain';
import type { SessionGateway } from '../ports';

export interface SubmitPromptInput {
  sessionId: string;
  text: string;
  operationId?: OperationId;
  whenBusy?: 'followUp' | 'steer';
}

export interface SubmitPromptOutput {
  accepted: boolean;
  operationId: OperationId;
}

/**
 * Submit a prompt to the agent
 *
 * Pure function: given SessionGateway (injected), return pure business result.
 * Testable: mock SessionGateway, test different outcomes.
 * Frameworks don't change this logic.
 */
export async function submitPrompt(
  gateway: SessionGateway,
  input: SubmitPromptInput
): Promise<SubmitPromptOutput> {
  // Generate operationId if not provided (client-side generation)
  const operationId =
    input.operationId || createOperationId(crypto.randomUUID());

  // Validate session exists (business rule)
  const sessions = await gateway.list();
  const session = sessions.find((s) => s.id === input.sessionId);
  if (!session) {
    throw new Error(`Session ${input.sessionId} not found`);
  }

  // Validate text non-empty
  if (!input.text || input.text.trim().length === 0) {
    throw new Error('Prompt text cannot be empty');
  }

  // Submit via gateway
  const result = await gateway.submit({
    sessionId: input.sessionId,
    text: input.text,
    operationId,
    whenBusy: input.whenBusy,
  });

  return {
    accepted: result.accepted,
    operationId: operationId as OperationId,
  };
}
