// Consumes the session's SSE stream and folds it into the same Query key the
// transcript query owns. After the first snapshot the stream is the only
// writer, so the page never holds a second copy of the conversation.
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import {
  applyFrame,
  emptyView,
  nextBackoff,
  shouldReconnect,
  type AgentView,
  type StreamFrame,
} from '@/modules/agent/domain';
import { agentKeys } from '@/hooks/agent-keys';

/** Give up after this many consecutive reconnects that never saw a frame. */
const MAX_ATTEMPTS = 8;
/** At most two streams per user; a third tab gets the UI hint instead. */
const MAX_CONNECTIONS = 2;

let openConnections = 0;

export interface AgentStreamOptions {
  sessionId: string;
  enabled?: boolean;
  /** Called when this tab would exceed the per-user stream limit. */
  onLimitReached?: () => void;
}

export function useAgentStream({
  sessionId,
  enabled = true,
  onLimitReached,
}: AgentStreamOptions) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!sessionId || !enabled) return;

    if (openConnections >= MAX_CONNECTIONS) {
      onLimitReached?.();
      return;
    }

    let cancelled = false;
    let attempt = 0;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const write = (frame: StreamFrame) => {
      queryClient.setQueryData<AgentView>(
        agentKeys.messages(sessionId),
        (previous) => applyFrame(previous ?? emptyView, frame)
      );
    };

    const scheduleReconnect = () => {
      if (cancelled) return;
      if (attempt >= MAX_ATTEMPTS) {
        // Out of retries. Write the terminal frame into the cached view so the
        // page can say why it stopped instead of spinning forever.
        write({ kind: 'end', reason: 'error' });
        return;
      }
      const delay = nextBackoff(attempt);
      attempt += 1;
      timer = setTimeout(() => void connect(), delay);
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
                // `error` after the host's own reason; keeping the first is
                // what stops the page blaming the network for a clean stop.
                if (endReason === null) {
                  endReason = frame.reason;
                  write(frame);
                }
              } else {
                write(frame);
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
        const response = await fetch(
          `/api/agent/sessions/${sessionId}/events`,
          {
            headers: { accept: 'text/event-stream' },
            // Same-origin cookie auth: EventSource cannot send headers.
            credentials: 'include',
            signal: controller.signal,
          }
        );
        const contentType = response.headers.get('content-type') ?? '';
        if (
          !response.ok ||
          !response.body ||
          // A 200 `respErr` body is JSON, not SSE. Parsing it as frames would
          // leave the page on a spinner that never resolves.
          !contentType.toLowerCase().includes('text/event-stream')
        ) {
          throw new Error(`Stream failed: ${response.status}`);
        }
        // The attempt budget resets only once this stream produces a frame;
        // otherwise a server that returns an empty 200 would be retried forever.
        const endReason = await consume(response.body, () => {
          attempt = 0;
        });
        if (endReason === null) {
          // The body ended without an `end` frame. Reconnect into a fresh
          // snapshot rather than leaving the last frame as the final word.
          scheduleReconnect();
        } else if (shouldReconnect(endReason)) {
          scheduleReconnect();
        } else {
          // Terminal: the reducer kept the reason in the cached view. Refresh
          // the session list once, so its activity and counts are not stale.
          void queryClient.invalidateQueries({
            queryKey: agentKeys.sessions(),
          });
        }
      } catch (error) {
        if (cancelled || (error as Error)?.name === 'AbortError') return;
        scheduleReconnect();
      }
    };

    openConnections += 1;
    void connect();

    return () => {
      cancelled = true;
      openConnections -= 1;
      if (timer) clearTimeout(timer);
      controller?.abort();
    };
  }, [sessionId, enabled, queryClient, onLimitReached]);
}
