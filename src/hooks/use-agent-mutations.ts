// Mutations for the agent pages. Each one invalidates only the keys it can
// affect, and a submit carries a client-generated operationId persisted per
// conversation, so a retry after a dropped response (or after a reload) is
// idempotent on the host.
import { useMutation, useQueryClient } from '@tanstack/react-query';

import {
  beginSubmission,
  browserOperationStorage,
  forgetSubmission,
  recallSubmission,
} from '@/lib/agent-operation';
import { apiDelete, ApiError, apiPost } from '@/lib/api-client';
import { getUuid } from '@/lib/hash';
import { agentKeys } from '@/hooks/agent-keys';

export function useCreateAgentSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<{ id: string }>('/api/agent/sessions', {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: agentKeys.sessions() });
    },
  });
}

export interface SubmitPromptVars {
  sessionId: string;
  text: string;
  /** Reuse the id when retrying the same prompt; omit to recall or mint one. */
  operationId?: string;
  whenBusy?: 'followUp' | 'steer';
}

export function useSubmitPrompt() {
  return useMutation({
    mutationFn: ({
      sessionId,
      text,
      operationId,
      whenBusy,
    }: SubmitPromptVars) =>
      apiPost<{ accepted: boolean; operationId: string }>(
        `/api/agent/sessions/${sessionId}/messages`,
        {
          text,
          // A retry of the same prompt reuses the stored receipt; a new prompt
          // mints and stores one before the request leaves the browser.
          operationId:
            operationId ??
            beginSubmission({
              storage: browserOperationStorage(),
              sessionId,
              text,
              mint: getUuid,
            }).operationId,
          whenBusy,
        }
      ),
    // No invalidation: the transcript is owned by the events stream, and the
    // accepted receipt carries no transcript change of its own.
    onError: (error, { sessionId, text }) => {
      // A response (even an error envelope) means the server refused or handled
      // the submit: if it charged, the route refunded, and reusing the key would
      // run the retry against a reservation that no longer exists. Keep the key
      // only for a lost response (network or timeout), where a reload is exactly
      // the case that must reuse the receipt.
      if (!(error instanceof ApiError)) return;
      const storage = browserOperationStorage();
      if (recallSubmission(storage, sessionId, text) === null) return;
      forgetSubmission(storage, sessionId);
    },
  });
}

export function useAbortSession() {
  return useMutation({
    mutationFn: ({
      sessionId,
      operationId,
    }: {
      sessionId: string;
      operationId?: string;
    }) =>
      apiPost<{ aborted: boolean }>(`/api/agent/sessions/${sessionId}/abort`, {
        operationId,
      }),
  });
}

/**
 * Archive a conversation.
 *
 * The host has no delete, so this removes it from the list instead of erasing
 * pi's rows — see `AgentSession.remove` and docs/UPSTREAM.md.
 */
export function useDeleteAgentSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId }: { sessionId: string }) =>
      apiDelete<{ removed: boolean }>(`/api/agent/sessions/${sessionId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: agentKeys.sessions() });
    },
  });
}
