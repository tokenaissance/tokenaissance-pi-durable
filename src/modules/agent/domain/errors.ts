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
