// The session list: one query, reused by SSR loaders and the client.
import { queryOptions, useQuery } from '@tanstack/react-query';

import type { SessionSummary } from '@/modules/agent/domain';
import { apiGet } from '@/lib/api-client';
import { agentKeys } from '@/hooks/agent-keys';

export const agentSessionsQueryOptions = () =>
  queryOptions({
    queryKey: agentKeys.sessions(),
    queryFn: () => apiGet<SessionSummary[]>('/api/agent/sessions'),
    // The list changes when a conversation is created or a run starts, and
    // both are user actions we invalidate explicitly.
    staleTime: 60_000,
  });

export function useAgentSessions() {
  return useQuery(agentSessionsQueryOptions());
}
