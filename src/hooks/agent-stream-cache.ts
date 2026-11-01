// One stream frame into the cached transcript, plus the one side effect a
// frame can have on the session list.
import type { QueryClient } from '@tanstack/react-query';

import {
  applyFrame,
  emptyView,
  applyStreamFailure as foldStreamFailure,
  shouldReconnect,
  type AgentView,
  type StreamFailure,
  type StreamFrame,
} from '@/modules/agent/domain';
import { agentKeys } from '@/hooks/agent-keys';

/**
 * Refresh the session list now.
 *
 * The list carries the title (taken from the first prompt), the message count
 * and the activity time — all of which a submit or a finished run changes while
 * the stream already owns the transcript. Called from an event handler, never
 * from render.
 */
export function refreshAgentSessions(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: agentKeys.sessions() });
}

/**
 * Whether this frame ends a run the view had in flight.
 *
 * A healthy run does not close the stream: the host sends `run_end` inside a
 * batch and keeps the socket open for the next prompt, so `end` is not the
 * signal to refresh on. `end` only ends a run for a terminal reason (abort,
 * error, a closed conversation); the reconnect reasons leave the run alone
 * because the next snapshot rebuilds it.
 */
export function endsRun(previous: AgentView, frame: StreamFrame): boolean {
  if (frame.kind === 'end') {
    return previous.running && !shouldReconnect(frame.reason);
  }
  return previous.running && !applyFrame(previous, frame).running;
}

/**
 * The write path for one frame: commit the view, then refresh the session list
 * if that frame ended the run.
 *
 * Everything the stream writes goes through here — a token batch never ends a
 * run, so only `run_end` (or the terminal `end`, or a snapshot that reports the
 * run is gone) invalidates the list, once.
 */
export function applyStreamFrame(
  queryClient: QueryClient,
  sessionId: string,
  frame: StreamFrame
): AgentView {
  const key = agentKeys.messages(sessionId);
  const previous = queryClient.getQueryData<AgentView>(key) ?? emptyView;
  const next = applyFrame(previous, frame);
  queryClient.setQueryData<AgentView>(key, next);
  if (endsRun(previous, frame)) refreshAgentSessions(queryClient);
  return next;
}

/**
 * The write path for a terminal refusal: the same cache key, so the page that
 * renders the view sees it, and no frame can overwrite it until a snapshot.
 *
 * The transport and the transcript read both land here, so a foreign id looks
 * the same whichever request learned it first.
 */
export function applyStreamFailure(
  queryClient: QueryClient,
  sessionId: string,
  failure: StreamFailure
): AgentView {
  const key = agentKeys.messages(sessionId);
  const previous = queryClient.getQueryData<AgentView>(key) ?? emptyView;
  const next = foldStreamFailure(previous, failure);
  queryClient.setQueryData<AgentView>(key, next);
  return next;
}
