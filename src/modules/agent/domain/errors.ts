/**
 * Domain errors the agent surface can answer for.
 *
 * They live here, not beside the Durable Object, because a route that imports
 * them from `core/agent-runtime/agent-session` drags `cloudflare:workers` into
 * the app bundle and the build stops resolving it.
 */

/** A conversation the user removed (or is removing) cannot take new work. */
export class ArchivedConversationError extends Error {
  constructor(sessionId: string) {
    super(`Conversation ${sessionId} was removed`);
    this.name = 'ArchivedConversationError';
  }
}

/**
 * A conversation a subagent tool owns is not one of the user's conversations.
 *
 * pi stores it like any other conversation, so without this refusal the child
 * has a reachable id: its transcript would render, its delete would try to tear
 * down a workspace that belongs to the parent, and its files route would open a
 * container that was never started (the child's own id names no container).
 * Routes answer it the same way as an unknown id, so a child's existence is not
 * discoverable through the API.
 */
export class SubagentConversationError extends Error {
  constructor(sessionId: string) {
    super(`Conversation ${sessionId} belongs to a subagent`);
    this.name = 'SubagentConversationError';
  }
}
