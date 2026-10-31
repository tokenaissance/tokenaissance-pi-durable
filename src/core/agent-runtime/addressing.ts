/**
 * How a conversation is addressed outside its own object.
 *
 * pi numbers conversations per store: the first one is `1`, the next `2`, and that
 * counter lives inside the user's `AgentSession` object. The Sandbox objects and the
 * R2 backup prefixes were named with that number alone, and a Durable Object
 * namespace is global — so `sandbox "7"` meant *every* user's seventh conversation.
 * Measured on dev before this file existed: eleven accounts shared one workspace,
 * and `GET /api/agent/sessions/7/files` served whichever of them had written last.
 *
 * The id is namespaced with the user it belongs to. Nothing else changes: pi still
 * sees its own small integers, the URL keeps `/agent/7`, and the namespace is derived
 * from the caller rather than read from the request.
 */
export function sandboxName(userId: string, conversationId: string): string {
  if (!userId) throw new Error('sandboxName needs a user id');
  if (!conversationId) throw new Error('sandboxName needs a conversation id');
  return `${userId}:${conversationId}`;
}

/**
 * The `ConversationWorkspace` object for one conversation.
 *
 * Same user/conversation pair as `sandboxName`, under its own prefix: the two
 * classes are separate namespaces, and a name that matched the container's would
 * make an object id look interchangeable with the Sandbox it does not belong to.
 */
export function workspaceName(userId: string, conversationId: string): string {
  if (!userId) throw new Error('workspaceName needs a user id');
  if (!conversationId) throw new Error('workspaceName needs a conversation id');
  return `ws:${userId}:${conversationId}`;
}
