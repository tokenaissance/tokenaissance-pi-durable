// One conversation's transcript. The SSE stream writes into this same key
// through setQueryData, so the page never keeps a second copy of the view.
import { queryOptions, useQuery } from '@tanstack/react-query';

import type { TranscriptEntry } from '@/modules/agent/domain';
import { apiGet } from '@/lib/api-client';
import { agentKeys } from '@/hooks/agent-keys';

export const agentMessagesQueryOptions = (id: string) =>
  queryOptions({
    queryKey: agentKeys.messages(id),
    queryFn: () =>
      apiGet<TranscriptEntry[]>(`/api/agent/sessions/${id}/messages`),
    // Staleness is driven by stream frames, not by refetching: a refetch here
    // would fight the stream for ownership of the same data.
    staleTime: Infinity,
  });

export function useAgentMessages(id: string) {
  return useQuery({ ...agentMessagesQueryOptions(id), enabled: !!id });
}
