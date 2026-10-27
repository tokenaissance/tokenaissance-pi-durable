// Query keys for the agent pages, one factory so invalidation is precise.
// Hierarchy: ['agent', 'sessions'] → ['agent', 'session', id] → transcript.

export const agentKeys = {
  all: ['agent'] as const,
  sessions: () => [...agentKeys.all, 'sessions'] as const,
  session: (id: string) => [...agentKeys.all, 'session', id] as const,
  messages: (id: string) => [...agentKeys.all, 'messages', id] as const,
  // One directory per key: opening a folder is its own read of the container, and a
  // sibling directory's listing is not a stale version of it.
  workspace: (id: string, dir: string) =>
    [...agentKeys.all, 'workspace', id, dir] as const,
};
