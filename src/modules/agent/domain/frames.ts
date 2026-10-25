/**
 * Folding stream frames into view state (Entities layer, pure).
 *
 * Shared by both sides on purpose: the Durable Object maps host entries into
 * `TranscriptEntry` for snapshots, and the browser maps `entry_appended`
 * events the same way. One function means the two never drift.
 */

import type { StreamFrame, TranscriptEntry } from './session';

/** What the conversation view holds: committed entries plus in-flight text. */
export interface AgentView {
  entries: TranscriptEntry[];
  /** Assistant text that has streamed but not yet become an entry. */
  live: string;
}

export const emptyView: AgentView = { entries: [], live: '' };

/** pi entry record → the flat shape the UI renders. */
export function toTranscriptEntry(entry: {
  kind: string;
  data?: unknown;
}): TranscriptEntry {
  const data = (entry.data ?? {}) as Record<string, unknown>;
  const text = typeof data.text === 'string' ? data.text : '';
  const timestamp =
    typeof data.timestamp === 'string'
      ? data.timestamp
      : new Date(0).toISOString();

  switch (entry.kind) {
    case 'pi.user':
      return { kind: 'user', timestamp, text };
    case 'pi.assistant':
      return { kind: 'assistant', timestamp, text };
    case 'pi.system':
      return { kind: 'system', timestamp, message: text };
    case 'pi.reset':
      return { kind: 'reset', timestamp, handoff: text || undefined };
    case 'pi.tool-result':
      return {
        kind: 'tool-result',
        timestamp,
        toolCallId: typeof data.toolCallId === 'string' ? data.toolCallId : '',
        result: text,
      };
    default:
      return { kind: 'system', timestamp, message: text };
  }
}

/**
 * One frame applied to the view.
 *
 * `snapshot` rebuilds from scratch (that is what makes reconnect safe),
 * `batch` appends, and `end` only clears the in-flight text — the stream is
 * closed by the caller, not by this reducer.
 */
export function applyFrame(view: AgentView, frame: StreamFrame): AgentView {
  switch (frame.kind) {
    case 'snapshot':
      return { entries: frame.data.entries, live: '' };

    case 'batch': {
      let { entries, live } = view;
      for (const event of frame.data) {
        switch (event.type) {
          case 'entry_appended': {
            const entry = (event.payload as { entry?: unknown }).entry;
            if (entry)
              entries = [...entries, toTranscriptEntry(entry as never)];
            // The committed entry replaces whatever streamed for it.
            live = '';
            break;
          }
          case 'message_update': {
            const changes = (event.payload as { changes?: unknown }).changes;
            if (Array.isArray(changes)) {
              for (const change of changes) {
                if (
                  change &&
                  typeof change === 'object' &&
                  (change as { type?: string }).type === 'text_delta' &&
                  typeof (change as { delta?: unknown }).delta === 'string'
                ) {
                  live += (change as { delta: string }).delta;
                }
              }
            }
            break;
          }
          case 'run_end':
            live = '';
            break;
          default:
            break;
        }
      }
      return { entries, live };
    }

    case 'end':
      return view;
  }
}

/** Fold a whole stream of frames; exposed for loaders and tests. */
export function applyFrames(
  view: AgentView,
  frames: readonly StreamFrame[]
): AgentView {
  return frames.reduce(applyFrame, view);
}
