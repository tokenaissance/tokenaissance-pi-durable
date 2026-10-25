// Query keys for the agent pages, one factory so invalidation is precise.
// Hierarchy: ['agent', 'sessions'] → ['agent', 'session', id] → transcript.

export const agentKeys = {
  all: ['agent'] as const,
  sessions: () => [...agentKeys.all, 'sessions'] as const,
  session: (id: string) => [...agentKeys.all, 'session', id] as const,
  messages: (id: string) => [...agentKeys.all, 'messages', id] as const,
};
