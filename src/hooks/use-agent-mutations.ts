// Mutations for the agent pages. Each one invalidates only the keys it can
// affect, and a submit carries a client-generated operationId so a retry after
// a dropped response is idempotent on the host.
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { apiDelete, apiPost } from '@/lib/api-client';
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
  /** Reuse the id when retrying the same prompt; omit to mint a new one. */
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
          operationId: operationId ?? getUuid(),
          whenBusy,
        }
      ),
    // No invalidation: the transcript is owned by the events stream, and the
    // accepted receipt carries no transcript change of its own.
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
      apiDelete<{ removed: boolean; workspaceRemoved?: boolean }>(
        `/api/agent/sessions/${sessionId}`
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: agentKeys.sessions() });
    },
  });
}
