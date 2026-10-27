// One directory of a conversation's workspace, for the file panel.
//
// The panel is the only caller, and it asks lazily: listing a directory starts the
// conversation's container if it is stopped, so opening a conversation — or the
// transcript rendering — must never do it.
import { queryOptions, useQuery } from '@tanstack/react-query';

import { apiGet } from '@/lib/api-client';
import { workspaceListUrl, type WorkspaceListing } from '@/lib/workspace-files';
import { agentKeys } from '@/hooks/agent-keys';

export const agentWorkspaceQueryOptions = (id: string, dir: string) =>
  queryOptions({
    queryKey: agentKeys.workspace(id, dir),
    queryFn: () => apiGet<WorkspaceListing>(workspaceListUrl(id, dir)),
    // Every miss may start a container, so a failure is retried by the reader — the
    // panel offers a button — rather than by a background retry loop that would start
    // one attempt per backoff step.
    retry: false,
    // The agent writes while the reader looks, so a listing is never trusted for long:
    // the panel also refetches on open and offers a refresh button.
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });

export function useAgentWorkspace(id: string, dir: string, enabled: boolean) {
  return useQuery({
    ...agentWorkspaceQueryOptions(id, dir),
    enabled: enabled && Boolean(id),
  });
}
