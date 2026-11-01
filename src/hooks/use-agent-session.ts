// One conversation's view: the transcript plus the text still streaming into
// it. The SSE hook writes into this same key, so the page keeps no local copy.
import { useEffect } from 'react';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';

import {
  emptyView,
  streamFailureFromError,
  type AgentView,
  type TranscriptEntry,
} from '@/modules/agent/domain';
import { apiGet } from '@/lib/api-client';
import { agentKeys } from '@/hooks/agent-keys';
import { applyStreamFailure } from '@/hooks/agent-stream-cache';

export const agentViewQueryOptions = (id: string) =>
  queryOptions({
    queryKey: agentKeys.messages(id),
    // The signal is consumed by `fetch`: leaving the page or switching
    // conversations aborts the GET instead of letting a slow transcript land
    // in a cache nobody is looking at any more.
    queryFn: async ({ signal }): Promise<AgentView> => {
      const entries = await apiGet<TranscriptEntry[]>(
        `/api/agent/sessions/${id}/messages`,
        { signal }
      );
      // A cold load has no run information; the stream's first snapshot carries it.
      return { entries, live: '', liveThinking: '', running: false };
    },
    // Staleness is driven by stream frames, not by refetching: a refetch here
    // would fight the stream for ownership of the same data.
    //
    // No `initialData`: TanStack treats initial data as fresh for `staleTime`,
    // and with Infinity that means the queryFn never runs and the transcript
    // stays empty forever. The empty view is a render fallback instead.
    staleTime: Infinity,
  });

export function useAgentView(id: string): AgentView {
  const queryClient = useQueryClient();
  const { data, error } = useQuery({
    ...agentViewQueryOptions(id),
    enabled: !!id,
  });

  // The transcript read can be the first request to learn that the
  // conversation is missing (a foreign id, a removed one, an expired session).
  // Fold that into the same cached view the stream writes, so the page has one
  // answer: an error the page never renders is how a 404 became an empty
  // conversation with a live composer.
  useEffect(() => {
    if (!id || !error) return;
    const failure = streamFailureFromError(error);
    if (failure) applyStreamFailure(queryClient, id, failure);
  }, [id, error, queryClient]);

  // Unmount and a conversation change both unsubscribe this observer, and the
  // consumer above turns that into an abort. Cancelling explicitly keeps the
  // intent visible here and covers a query that another observer keeps alive.
  useEffect(() => {
    if (!id) return;
    return () => {
      void queryClient.cancelQueries({ queryKey: agentKeys.messages(id) });
    };
  }, [id, queryClient]);

  return data ?? emptyView;
}
