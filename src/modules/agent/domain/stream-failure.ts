/**
 * Refusals a stream cannot recover from by asking again.
 *
 * Layer: Entities. The transport (the browser's fetch, the Durable Object pipe)
 * is not here; the decision about what an answer *means* is, so it can be
 * checked without a network.
 *
 * The bug this exists for: the relay retried every non-2xx answer eight times
 * (~35 s) and then reported a generic `error`. A foreign conversation id (404),
 * a removed one (410), a quota refusal (429) and a signed-out watch (an HTTP
 * 200 envelope whose message is `Unauthorized`) all answer the same way however
 * many times they are asked, so the retries bought nothing and the page ended
 * up rendering an empty conversation with a live composer instead of saying the
 * conversation does not exist.
 */

export type StreamFailureKind =
  /** No session: signing in again is the only fix. */
  | 'unauthorized'
  /** No such conversation, or not this user's. */
  | 'not_found'
  /** The conversation was removed. */
  | 'gone'
  /** Rate limited: retrying now makes it worse. */
  | 'rate_limited'
  /** Any other refusal the route explained in its envelope. */
  | 'refused'
  /** The retry budget ran out on network/5xx failures. */
  | 'unavailable';

export interface StreamFailure {
  kind: StreamFailureKind;
  /** The HTTP status behind it; 0 when no response arrived. */
  status: number;
  /** What the page shows instead of an empty conversation. */
  message: string;
}

/** The default sentence per kind, when the answer carried none. */
export const STREAM_FAILURE_MESSAGE: Record<StreamFailureKind, string> = {
  unauthorized: 'Your session has expired. Sign in again to continue.',
  not_found: 'This conversation does not exist.',
  gone: 'This conversation was removed.',
  rate_limited: 'Too many requests. Try again in a moment.',
  refused: 'The conversation stream was refused.',
  // Unchanged on purpose: this is the sentence the page showed when the old
  // retry budget was spent, so exhausted retries still read the same way.
  unavailable: 'The stream ended unexpectedly.',
};

/**
 * The statuses that answer the same way however many times they are asked.
 *
 * Everything else keeps the bounded retry: a 5xx, a proxy error page or a
 * dropped connection may be transient. `403` is deliberately absent — no agent
 * route answers it, and an unexpected one is better retried than guessed at.
 */
const TERMINAL_STATUS: Record<number, StreamFailureKind> = {
  401: 'unauthorized',
  404: 'not_found',
  410: 'gone',
  429: 'rate_limited',
};

/** Whether a status is terminal (no retry) rather than retryable. */
export function isTerminalStatus(status: number): boolean {
  return status in TERMINAL_STATUS;
}

/** A failure with the answer's own message, or the kind's default. */
export function streamFailure(
  kind: StreamFailureKind,
  status: number,
  message?: string
): StreamFailure {
  const text = typeof message === 'string' ? message.trim() : '';
  return {
    kind,
    status,
    message: text || STREAM_FAILURE_MESSAGE[kind],
  };
}

/** `Unauthorized` is how this app's envelopes spell "no session". */
export function isUnauthorizedMessage(message: string | undefined): boolean {
  return /unauthori[sz]ed/i.test(message ?? '');
}

/** What one refusal says about itself: a status, an envelope reason, a message. */
export interface StreamRefusalSource {
  /** The HTTP status, when one arrived. */
  status?: number;
  /** The envelope's `message`, when the body was readable. */
  message?: string;
  /** The envelope's `data.reason` (`not_found`, `archived`, …). */
  reason?: string;
}

/**
 * Classify a refusal, or null when it is worth another attempt.
 *
 * The same function answers for the SSE open (which has a status) and for the
 * transcript read (an `ApiError`, whose `code` is the envelope's, not an HTTP
 * status), so the two paths cannot disagree about what a missing conversation
 * is.
 */
export function classifyStreamRefusal(
  source: StreamRefusalSource
): StreamFailure | null {
  const status = source.status ?? 0;
  const byStatus = status ? TERMINAL_STATUS[status] : undefined;
  if (byStatus) return streamFailure(byStatus, status, source.message);

  // A route that answers 404/410 through a proxy or a different status still
  // says why in the envelope; honour it before reading the message.
  if (source.reason === 'not_found') {
    return streamFailure('not_found', status, source.message);
  }
  if (source.reason === 'archived') {
    return streamFailure('gone', status, source.message);
  }
  if (isUnauthorizedMessage(source.message)) {
    return streamFailure('unauthorized', status, source.message);
  }
  return null;
}

/**
 * The same classification for a failed transcript read.
 *
 * `ApiError` unwraps `{ code, message, data }`, so the reason lives on `data`
 * and the message is the envelope's. A failure that is not terminal (a 500 on
 * the read, while the stream may still be serving) returns null and leaves the
 * view to the stream.
 */
export function streamFailureFromError(error: unknown): StreamFailure | null {
  if (typeof error !== 'object' || error === null) return null;
  const message = (error as { message?: unknown }).message;
  const data = (error as { data?: unknown }).data;
  const reason =
    typeof data === 'object' && data !== null
      ? (data as { reason?: unknown }).reason
      : undefined;
  return classifyStreamRefusal({
    message: typeof message === 'string' ? message : undefined,
    reason: typeof reason === 'string' ? reason : undefined,
  });
}
