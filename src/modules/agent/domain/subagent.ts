/**
 * Bounds and answer shaping for the `subagent` tool.
 *
 * Layer: Entities.
 *
 * The runtime half of a subagent — creating the child conversation, leasing a
 * slot against the object, waiting for the settlement — lives in the adapter
 * (`core/agent-runtime/tools/subagent.ts`) because only it can talk to pi. The
 * numbers and the two decisions below are pure, so a reviewer can check them
 * without booting a Worker: at most `MAX_DEPTH` levels, at most
 * `MAX_CONCURRENT` children at once, one `TIMEOUT_MS` budget, and an answer no
 * longer than `ANSWER_MAX_CHARS`.
 *
 * Depth is the one that must not drift: a child that can make a child is an
 * unbounded fan-out of billing, tokens and containers. `maySpawnChild` is the
 * rule and the tool calls it before it writes anything.
 */

/**
 * Deepest conversation a subagent may reach. Depth 1: the user's conversation
 * is depth 0 and may delegate; a child may not delegate again.
 */
export const SUBAGENT_MAX_DEPTH = 1;

/**
 * Child runs that may be in flight at once.
 *
 * A tool round is serialized by the tool's `executionMode: 'sequential'`, but
 * two conversations in one object can each call the tool, and one Durable
 * Object hosts every conversation of a user. Two slots bound the container
 * load without serializing unrelated work.
 */
export const SUBAGENT_MAX_CONCURRENT = 2;

/** Wall-clock budget of one child run, from admission to answer. */
export const SUBAGENT_TIMEOUT_MS = 120_000;

/**
 * Answer characters kept in the parent's context.
 *
 * The child's transcript is its own; what crosses back is one string, and a
 * long answer would spend the parent's context on someone else's research.
 */
export const SUBAGENT_ANSWER_MAX_CHARS = 8_000;

/** Conversations read per `scanConversations` page. */
export const SUBAGENT_SCAN_PAGE_SIZE = 50;

/**
 * Hard stop for the subtree scan at settlement.
 *
 * A cursor is backend-owned JSON; a page that keeps answering with a cursor
 * must not spin a settlement forever. 20 × 50 = 1000 children is far past what
 * depth 1 can produce in one conversation.
 */
export const SUBAGENT_SCAN_MAX_PAGES = 20;

/**
 * Whether a conversation at this level may delegate.
 *
 * `isSubagent` is true for a conversation the tool created. Such a conversation
 * is already at `SUBAGENT_MAX_DEPTH`, so it may not create another one.
 */
export function maySpawnChild(isSubagent: boolean): boolean {
  return SUBAGENT_MAX_DEPTH > 0 && !isSubagent;
}

/**
 * Tokens the whole subtree has spent: the conversation plus its children.
 *
 * A child's run is not submitted through `AgentSession.submit`, so it has no
 * settlement of its own — the parent's settlement covers the tree. Its tokens
 * are therefore added here, once, and the parent's watermark becomes the
 * subtree watermark. A negative or non-finite count is not a credit: it is
 * ignored rather than lowering the total.
 */
export function subtreeTokens(
  ownTokens: number,
  childTokens: readonly number[]
): number {
  let total = finiteTokens(ownTokens);
  for (const tokens of childTokens) total += finiteTokens(tokens);
  return total;
}

function finiteTokens(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

export interface TruncatedAnswer {
  /** The answer as the parent's model sees it; carries the notice when cut. */
  text: string;
  truncated: boolean;
}

/**
 * Cut one child answer to the parent's budget, saying that it was cut.
 *
 * A silent cut reads to the model as "the child stopped talking"; the notice
 * makes the missing tail a fact the model can act on (ask the child again, or
 * read the file the child wrote).
 */
export function truncateAnswer(
  answer: string,
  limit = SUBAGENT_ANSWER_MAX_CHARS
): TruncatedAnswer {
  const text = answer.trim();
  // Count code points, not UTF-16 units: half a surrogate pair is not text.
  const points = Array.from(text);
  if (points.length <= limit) return { text, truncated: false };
  return {
    text: `${points
      .slice(0, limit)
      .join('')
      .trimEnd()}\n\n[answer truncated at ${limit} characters]`,
    truncated: true,
  };
}
