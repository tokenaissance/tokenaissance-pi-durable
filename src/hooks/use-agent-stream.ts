// Consumes the session's SSE stream and folds it into the same Query key the
// transcript query owns. After the first snapshot the stream is the only
// writer, so the page never holds a second copy of the conversation.
//
// The connection policy (retry budget, terminal statuses) lives in
// `agent-stream-client.ts`; this file only wires it to React's lifecycle and to
// the cache.
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import {
  applyStreamFailure,
  applyStreamFrame,
} from '@/hooks/agent-stream-cache';
import { openAgentStream } from '@/hooks/agent-stream-client';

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

    const stream = openAgentStream({
      sessionId,
      // The shared write path also refreshes the session list when a frame
      // ends a run; a run that only streams tokens leaves the list alone.
      onFrame: (frame) => applyStreamFrame(queryClient, sessionId, frame),
      // A refusal no retry can fix (404/410/401/429) reaches the view, so a
      // foreign or removed id renders as missing instead of as an empty
      // conversation whose composer would post into a 404.
      onFailure: (failure) =>
        applyStreamFailure(queryClient, sessionId, failure),
    });
    openConnections += 1;

    return () => {
      openConnections -= 1;
      stream.stop();
    };
  }, [sessionId, enabled, queryClient, onLimitReached]);
}
