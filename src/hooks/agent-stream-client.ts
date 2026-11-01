// The transport behind `useAgentStream`: one SSE request to a conversation, the
// bounded reconnect policy around it, and the answers that must not be retried.
//
// Deliberately not a hook. The retry policy is where the defects were, so it is
// plain code that a test can drive with a fake `fetch` and a manual clock —
// importing React here would make every classification test need a renderer.
import {
  classifyStreamRefusal,
  nextBackoff,
  shouldReconnect,
  streamFailure,
  type StreamFailure,
  type StreamFrame,
} from '@/modules/agent/domain';

/** Give up after this many consecutive reconnects that never saw a frame. */
export const MAX_STREAM_ATTEMPTS = 8;

/** The URL a conversation's stream is served from. */
export function streamUrl(sessionId: string): string {
  return `/api/agent/sessions/${sessionId}/events`;
}

/** What one response turned out to be. */
export type StreamOpening =
  /** A live SSE body; read frames from it. */
  | { kind: 'stream'; body: ReadableStream<Uint8Array> }
  /** An answer no retry can improve. */
  | { kind: 'terminal'; failure: StreamFailure }
  /** Worth another attempt (5xx, a proxy page, a truncated response). */
  | { kind: 'retryable' };

/**
 * The `code`, `message` and `data.reason` an app-envelope body carries, when
 * the body is readable JSON at all.
 */
async function readEnvelope(
  response: Response
): Promise<{ code?: number; message?: string; reason?: string }> {
  try {
    const text = await response.text();
    if (!text) return {};
    const parsed = JSON.parse(text) as {
      code?: unknown;
      message?: unknown;
      data?: { reason?: unknown };
    };
    return {
      code: typeof parsed?.code === 'number' ? parsed.code : undefined,
      message: typeof parsed?.message === 'string' ? parsed.message : undefined,
      reason:
        typeof parsed?.data?.reason === 'string'
          ? parsed.data.reason
          : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Classify the answer to a stream request before anything is read from it.
 *
 * A 200 is only a stream when it is `text/event-stream` **and** has a body: the
 * agent routes answer a refusal with an HTTP 200 JSON envelope
 * (`respErr('Unauthorized')`), so "ok" alone proves nothing. Everything that is
 * not a stream is classified once, here, instead of being retried as if the
 * status were the whole story.
 */
export async function openStreamResponse(
  response: Response
): Promise<StreamOpening> {
  const contentType = (
    response.headers.get('content-type') ?? ''
  ).toLowerCase();
  if (
    response.ok &&
    response.body &&
    contentType.includes('text/event-stream')
  ) {
    return { kind: 'stream', body: response.body };
  }

  const envelope = await readEnvelope(response);
  const failure = classifyStreamRefusal({
    status: response.status,
    message: envelope.message,
    reason: envelope.reason,
  });
  if (failure) return { kind: 'terminal', failure };

  // An `ok` response carrying this app's failure envelope (`code !== 0`) is the
  // route refusing, not a stream that went wrong: it will refuse the next
  // attempt the same way.
  if (response.ok && envelope.code !== undefined && envelope.code !== 0) {
    return {
      kind: 'terminal',
      failure: streamFailure('refused', response.status, envelope.message),
    };
  }
  return { kind: 'retryable' };
}

export interface AgentStreamOptions {
  sessionId: string;
  /** Called for every frame the host sends, in order. */
  onFrame: (frame: StreamFrame) => void;
  /** Called once, for a failure no retry can fix. */
  onFailure: (failure: StreamFailure) => void;
  /** Injected by the test; defaults to the global `fetch`. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Injected by the test; defaults to the global timers. */
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  maxAttempts?: number;
}

export interface AgentStream {
  /** Stop for good: no further request, no further callback. */
  stop: () => void;
}

/**
 * Open the conversation stream and keep it open.
 *
 * The attempt budget resets on the first frame of a stream and nowhere else: a
 * server that answers 200 with an empty body must keep consuming the budget,
 * while a reconnect after a `rotate` must not.
 */
export function openAgentStream(options: AgentStreamOptions): AgentStream {
  const { sessionId, onFrame, onFailure } = options;
  const request = options.fetch ?? ((url, init) => fetch(url, init));
  const schedule = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const unschedule =
    options.clearTimeout ?? ((handle) => clearTimeout(handle as never));
  const maxAttempts = options.maxAttempts ?? MAX_STREAM_ATTEMPTS;

  let cancelled = false;
  let attempt = 0;
  let controller: AbortController | null = null;
  let timer: unknown;

  /** A refusal is final: report it once and never ask again from this stream. */
  const finish = (failure: StreamFailure) => {
    if (cancelled) return;
    cancelled = true;
    onFailure(failure);
  };

  const scheduleReconnect = () => {
    if (cancelled) return;
    if (attempt >= maxAttempts) {
      // Out of retries: the page needs the reason, not another timer.
      finish(streamFailure('unavailable', 0));
      return;
    }
    const delay = nextBackoff(attempt);
    attempt += 1;
    timer = schedule(() => void connect(), delay);
  };

  /** Reads the body, applies frames, and reports how the host closed it. */
  const consume = async (
    body: ReadableStream<Uint8Array>,
    onFirstFrame: () => void
  ): Promise<string | null> => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let endReason: string | null = null;
    let sawFrame = false;

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('');
        if (data) {
          try {
            const frame = JSON.parse(data) as StreamFrame;
            if (!sawFrame) {
              sawFrame = true;
              // Only a stream that actually produced a frame counts as
              // healthy; a 200 that never speaks must keep consuming the
              // attempt budget.
              onFirstFrame();
            }
            if (frame.kind === 'end') {
              // The first end wins. The transport may append a fabricated
              // `error` after the host's own reason; keeping the first is what
              // stops the page blaming the network for a clean stop.
              if (endReason === null) {
                endReason = frame.reason;
                onFrame(frame);
              }
            } else {
              onFrame(frame);
            }
          } catch {
            // A malformed frame is dropped rather than killing the stream.
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
    return endReason;
  };

  const connect = async () => {
    if (cancelled) return;
    controller = new AbortController();
    try {
      const response = await request(streamUrl(sessionId), {
        headers: { accept: 'text/event-stream' },
        // Same-origin cookie auth: EventSource cannot send headers.
        credentials: 'include',
        signal: controller.signal,
      });
      const opening = await openStreamResponse(response);
      if (cancelled) return;

      // Terminal answers (401/404/410/429, or a 200 envelope that says
      // `Unauthorized`) are surfaced once. Retrying them cost ~35 s and then
      // reported the wrong thing: the conversation was missing, not the network.
      if (opening.kind === 'terminal') {
        finish(opening.failure);
        return;
      }
      if (opening.kind === 'retryable') {
        scheduleReconnect();
        return;
      }

      const endReason = await consume(opening.body, () => {
        attempt = 0;
      });
      if (endReason === null) {
        // The body ended without an `end` frame. Reconnect into a fresh
        // snapshot rather than leaving the last frame as the final word.
        scheduleReconnect();
      } else if (shouldReconnect(endReason)) {
        scheduleReconnect();
      }
      // A terminal end is finished: writing its frame already refreshed the
      // session list, because that frame ended the run in the cached view.
    } catch (error) {
      if (cancelled || (error as Error)?.name === 'AbortError') return;
      // A network failure is the one case the retry budget is for.
      scheduleReconnect();
    }
  };

  void connect();

  return {
    stop() {
      cancelled = true;
      if (timer !== undefined) unschedule(timer);
      controller?.abort();
    },
  };
}
