/**
 * The one answer for a conversation the caller may not serve, and the one for a
 * failure that is not the caller's fault.
 *
 * Layer: Interface Adapters. Every agent route that addresses a conversation by
 * id needs the same two decisions, and making them in six places is how they
 * drift: a missing id must not be distinguishable from a subagent's child, and
 * an internal failure must not put the object's error text in a response.
 *
 * ## Why `name` and not `instanceof`
 *
 * These errors are thrown inside the `AgentSession` Durable Object. RPC
 * reconstructs an exception on the caller's side, which keeps the name and the
 * message but not the prototype — so `error instanceof SubagentConversationError`
 * is false even for the exact class. The class check was therefore dead code,
 * and the same mistake made `messages.ts`'s 410/413 branches unreachable. The
 * predicates below match the name (and, for pi's own text, the message), which
 * is the part that survives the boundary.
 */

import { logAgentError } from '@/server/agent/telemetry';

import type { SessionGateway } from '@/modules/agent/ports';
import { respJson } from '@/lib/resp';

/** The message every "not the caller's conversation" response carries. */
export const CONVERSATION_NOT_FOUND_MESSAGE = 'Conversation not found';

/**
 * The 500 body for a failure the route cannot explain to the caller.
 *
 * Deliberately generic: an object's error may name storage keys, containers or
 * other users' ids, and none of that belongs in an HTTP response.
 */
export const GENERIC_ERROR_MESSAGE = 'Unable to complete the request';

/** The single 404 body for an unknown id and for a subagent's child id. */
export function conversationNotFound(): Response {
  return respJson(
    -1,
    CONVERSATION_NOT_FOUND_MESSAGE,
    { reason: 'not_found' },
    { status: 404 }
  );
}

function errorName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const name = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
}

function errorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return typeof error === 'string' ? error : '';
}

/**
 * Whether the object refused because the id names no conversation of this user.
 *
 * Two kinds qualify: a conversation a subagent tool owns (the object throws
 * `SubagentConversationError`), and an id pi itself does not know (`Unknown pi
 * session`, or `Invalid pi session` for a non-numeric id). Both must answer 404,
 * because a different answer for the first would make child ids enumerable.
 */
export function isUnknownConversation(error: unknown): boolean {
  if (errorName(error) === 'SubagentConversationError') return true;
  // pi names it "Unknown pi session" from `messages()`; its event stream uses
  // its own wording, and a route-level miss would turn a bogus id into a 500.
  return /Unknown (pi )?session|Invalid (pi )?session|Session not found|Conversation not found|Conversation .* does not exist/i.test(
    errorMessage(error)
  );
}

/**
 * Whether the conversation was removed by the user.
 *
 * A `410` is not a `404`: the id was real and the request will never succeed,
 * which is exactly the difference the client needs (stop polling, offer "new
 * conversation") from a mistyped id.
 */
export function isArchivedConversation(error: unknown): error is Error {
  return errorName(error) === 'ArchivedConversationError';
}

/**
 * Whether the conversation's workspace hit its byte cap.
 *
 * The object throws `WorkspaceFullError` on the next submission; the route
 * answers 413 with `reason: 'workspace_full'`, which the UI already knows how to
 * act on (delete files). The custom `bytes` property may not survive RPC, so the
 * type guard only promises `message`; read the number through
 * `workspaceFullBytes`.
 */
export function isWorkspaceFullConversation(
  error: unknown
): error is Error & { bytes?: number } {
  return errorName(error) === 'WorkspaceFullError';
}

/** The reported byte count when the error carried one across the boundary. */
export function workspaceFullBytes(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const bytes = (error as { bytes?: unknown }).bytes;
  return typeof bytes === 'number' && Number.isFinite(bytes)
    ? bytes
    : undefined;
}

/**
 * The response for any error a conversation route did not expect.
 *
 * Unknown/child ids answer the shared 404; everything else is a generic 500.
 * This stays a pure mapping: callers that have useful context log it themselves
 * (`logAgentError`), so a failure is never reported twice or not at all.
 */
export function sessionErrorResponse(error: unknown): Response {
  if (isUnknownConversation(error)) return conversationNotFound();
  return respJson(-1, GENERIC_ERROR_MESSAGE, undefined, { status: 500 });
}

/** What `startWatch` produces: the stream on success, the refusal otherwise. */
export type WatchStart =
  | { ok: true; frames: ReadableStream<Uint8Array> }
  | { ok: false; response: Response };

/**
 * Open the event stream, turning a refused conversation into a response.
 *
 * `watch()` throws before it returns a stream when the conversation is unknown,
 * is a subagent's child, or is archived. Without this catch that throw escapes
 * the events route as an unhandled 500 — and, worse, a child id's 500 is a
 * different answer from an unknown id's, which is what made child ids
 * enumerable. On success the stream is returned untouched; the route's framing,
 * heartbeat and rotation behaviour is unchanged.
 *
 * `userId` is for the log line only: an unexpected failure here is a
 * server-side incident and the next reader needs to know whose request produced
 * it. A refused id is not an incident, so that case answers 404 without an
 * error-level log.
 */
export async function startWatch(
  gateway: Pick<SessionGateway, 'watch'>,
  userId: string,
  sessionId: string
): Promise<WatchStart> {
  try {
    return { ok: true, frames: await gateway.watch(sessionId) };
  } catch (error) {
    if (!isUnknownConversation(error)) {
      logAgentError('watch.start_failed', error, { userId, sessionId });
    }
    return { ok: false, response: sessionErrorResponse(error) };
  }
}
