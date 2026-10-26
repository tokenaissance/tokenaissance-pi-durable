/**
 * Bounds on what a single user's agent object accumulates.
 *
 * The host has no delete (docs/UPSTREAM.md), so a conversation's rows stay in the
 * object's SQLite even after it is archived. That makes an unbounded conversation
 * count a storage problem, not just a UI one: the cap refuses to create rather than
 * silently archiving a user's work, and the message says what to do instead.
 */

/** Live (not archived) conversations one user may keep. */
export const MAX_LIVE_CONVERSATIONS = 50;

export type ConversationCapResult =
  | { allowed: true }
  | { allowed: false; limit: number };

/** Pure, so the boundary is tested without a Durable Object. */
export function checkConversationCap(liveCount: number): ConversationCapResult {
  return liveCount >= MAX_LIVE_CONVERSATIONS
    ? { allowed: false, limit: MAX_LIVE_CONVERSATIONS }
    : { allowed: true };
}
