// Consumes the session's SSE stream and folds it into the same Query key the
// transcript query owns. After the first snapshot the stream is the only
// writer, so the page never holds a second copy of the conversation.
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import {
  applyFrame,
  emptyView,
  type AgentView,
  type StreamFrame,
} from '@/modules/agent/domain';
import { agentKeys } from '@/hooks/agent-keys';

/** Backoff for a reconnect: 0.5s doubling to 8s, with jitter. */
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;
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
      const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
      attempt += 1;
      // Jitter keeps several tabs from reconnecting in lockstep.
      const delay = backoff * (0.75 + Math.random() * 0.5);
      timer = setTimeout(() => void connect(), delay);
    };

    /** Reads the body, applies frames, and reports how the host closed it. */
    const consume = async (
      body: ReadableStream<Uint8Array>
    ): Promise<string | null> => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let endReason: string | null = null;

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
              if (frame.kind === 'end') endReason = frame.reason;
              write(frame);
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
        if (!response.ok || !response.body) {
          throw new Error(`Stream failed: ${response.status}`);
        }
        attempt = 0;
        const endReason = await consume(response.body);
        // `rotate` (15-minute rotation) and `lag` (backlog over the limit) are
        // our own reasons and mean "reconnect". Anything else — a stop, a
        // closed session, a listener error — is final.
        if (endReason === 'rotate' || endReason === 'lag') {
          scheduleReconnect();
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
