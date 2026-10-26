/**
 * Folding stream frames into view state (Entities layer, pure).
 *
 * Shared by both sides on purpose: the Durable Object maps host entries into
 * `TranscriptEntry` for snapshots, and the browser maps `entry_appended`
 * events the same way. One function means the two never drift.
 */

import type { StreamFrame, ToolCall, TranscriptEntry } from './session';

/** What the conversation view holds: committed entries plus in-flight text. */
export interface AgentView {
  entries: TranscriptEntry[];
  /** Assistant text that has streamed but not yet become an entry. */
  live: string;
  /** Reasoning that has streamed for the turn in flight. */
  liveThinking: string;
  /**
   * Whether the host has a run in flight.
   *
   * Taken from `run_start` / `run_end` (and the snapshot's `run`), not from local
   * optimistic state: the client's own `isPending` clears the moment the 202 comes
   * back, which made Stop vanish while the agent was still working.
   */
  running: boolean;
}

export const emptyView: AgentView = {
  entries: [],
  live: '',
  liveThinking: '',
  running: false,
};

/**
 * pi entry record → the flat shape the UI renders.
 *
 * The text does **not** live in `data` — pi keeps model-visible content in
 * `model: Message[]` (pi-ai's own message shape), with `data` reserved for
 * application payloads. Verified against rows in pi_entries:
 *
 *   {"model":[{"role":"user","content":"say hi","timestamp":1792955399890}],
 *    "kind":"pi.user","id":13,"conversationId":7}
 *
 * so a message's text is `content` when it is a string, or the concatenated
 * `text` of its blocks when it is an array.
 */
export function toTranscriptEntry(entry: {
  kind: string;
  model?: unknown;
  data?: unknown;
}): TranscriptEntry {
  const messages = Array.isArray(entry.model) ? entry.model : [];
  const record = (entry.data ?? {}) as Record<string, unknown>;

  const text = messages.map(messageText).join('');
  const timestamp = messageTimestamp(messages) ?? new Date(0).toISOString();
  const toolCallId =
    typeof record.toolCallId === 'string'
      ? record.toolCallId
      : typeof (messages[0] as { toolCallId?: unknown })?.toolCallId ===
          'string'
        ? ((messages[0] as { toolCallId: string }).toolCallId as string)
        : '';

  switch (entry.kind) {
    case 'pi.user':
      return { kind: 'user', timestamp, text };
    case 'pi.assistant': {
      const failure = assistantError(messages);
      // The tool requests live in the message content as `toolCall` blocks; the
      // output arrives later as its own `tool-result` entry keyed by their id.
      const calls = assistantToolCalls(messages);
      const usage = assistantUsage(messages);
      const thinking = assistantThinking(messages);
      return {
        kind: 'assistant',
        timestamp,
        text,
        ...(calls.length ? { toolCalls: calls } : {}),
        ...(thinking ? { thinking } : {}),
        ...(usage ? { usage } : {}),
        ...(failure ? { error: failure } : {}),
      };
    }
    case 'pi.system':
      return { kind: 'system', timestamp, message: text };
    case 'pi.reset':
      return {
        kind: 'reset',
        timestamp,
        handoff:
          text ||
          (typeof record.handoff === 'string' ? record.handoff : undefined),
      };
    case 'pi.tool-result': {
      const images = messageImages(messages);
      return {
        kind: 'tool-result',
        timestamp,
        toolCallId,
        result: text,
        ...(images.length ? { images } : {}),
      };
    }
    default:
      return { kind: 'system', timestamp, message: text };
  }
}

/** Reasoning blocks of an assistant turn, concatenated. */
function assistantThinking(messages: unknown[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const typed = block as { type?: unknown; thinking?: unknown };
      // Redacted reasoning keeps its payload in `thinkingSignature`; there is
      // nothing readable to show, so an empty string is skipped below.
      if (typed?.type !== 'thinking') continue;
      if (typeof typed.thinking === 'string' && typed.thinking.trim()) {
        parts.push(typed.thinking);
      }
    }
  }
  return parts.join('\n\n');
}

/**
 * Usage recorded on an assistant turn.
 *
 * pi-ai puts it on the AssistantMessage (`input`/`output`/`totalTokens` plus
 * `cost.total`), so a conversation's spend is derivable from its own entries — no
 * need to have been watching the stream when it ran.
 */
function assistantUsage(messages: unknown[]):
  | {
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd?: number;
    }
  | undefined {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let found = false;
  for (const message of messages) {
    const usage = (
      message as {
        usage?: {
          input?: number;
          output?: number;
          totalTokens?: number;
          cost?: { total?: number };
        };
      }
    )?.usage;
    if (!usage) continue;
    found = true;
    inputTokens += Number(usage.input ?? 0);
    outputTokens += Number(usage.output ?? 0);
    totalTokens += Number(usage.totalTokens ?? 0);
    costUsd += Number(usage.cost?.total ?? 0);
  }
  if (!found) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens: totalTokens || inputTokens + outputTokens,
    ...(costUsd ? { costUsd } : {}),
  };
}

/** Tool requests of an assistant turn, in the order the model made them. */
function assistantToolCalls(messages: unknown[]): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const message of messages) {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const typed = block as {
        type?: unknown;
        id?: unknown;
        name?: unknown;
        arguments?: unknown;
      };
      if (typed?.type !== 'toolCall' || typeof typed.name !== 'string')
        continue;
      calls.push({
        id: typeof typed.id === 'string' ? typed.id : `call_${calls.length}`,
        name: typed.name,
        arguments:
          typed.arguments && typeof typed.arguments === 'object'
            ? (typed.arguments as Record<string, unknown>)
            : {},
      });
    }
  }
  return calls;
}

/** One pi-ai message → its text: a string content, or its text blocks. */
/** Image content blocks as data URLs, in the order the tool returned them. */
function messageImages(messages: unknown[]): string[] {
  const images: string[] = [];
  for (const message of messages) {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const typed = block as {
        type?: unknown;
        data?: unknown;
        mimeType?: unknown;
      };
      if (typed?.type !== 'image') continue;
      if (typeof typed.data !== 'string' || !typed.data) continue;
      const mime =
        typeof typed.mimeType === 'string' && typed.mimeType
          ? typed.mimeType
          : 'image/png';
      images.push(`data:${mime};base64,${typed.data}`);
    }
  }
  return images;
}

function messageText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object') {
        const text = (block as { text?: unknown }).text;
        if (typeof text === 'string') return text;
      }
      return '';
    })
    .join('');
}

/** Text of an assistant message carried by a `message` change. */
function assistantText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) =>
      block && typeof block === 'object' && 'text' in block
        ? String((block as { text?: unknown }).text ?? '')
        : ''
    )
    .join('');
}

/** A failed generation records `stopReason: 'error'` plus a human reason. */
function assistantError(messages: unknown[]): string | undefined {
  for (const message of messages) {
    const record = message as { stopReason?: unknown; errorMessage?: unknown };
    if (record?.stopReason === 'error') {
      return typeof record.errorMessage === 'string' && record.errorMessage
        ? record.errorMessage
        : 'Generation failed';
    }
  }
  return undefined;
}

/** First numeric `timestamp` (ms) among the messages, as ISO. */
function messageTimestamp(messages: unknown[]): string | null {
  for (const message of messages) {
    const at = (message as { timestamp?: unknown })?.timestamp;
    if (typeof at === 'number' && at > 0) return new Date(at).toISOString();
  }
  return null;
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
      return {
        entries: frame.data.entries,
        live: '',
        liveThinking: '',
        running: Boolean(frame.data.run),
      };

    case 'batch': {
      let { entries, live } = view;
      let liveThinking = view.liveThinking;
      let running = view.running;
      for (const event of frame.data) {
        switch (event.type) {
          case 'entry_appended':
          case 'message_end': {
            // pi announces a committed entry as `message_end` (the payload
            // carries the entry) and, for entries that are not messages, as
            // `entry_appended`. A batch never contains `entry_appended` for a
            // message, so handling only that event leaves the live view frozen
            // even though the frames arrive.
            const entry = (event.payload as { entry?: unknown }).entry;
            if (entry) {
              entries = appendUnique(
                entries,
                toTranscriptEntry(entry as never)
              );
              // The committed entry replaces whatever streamed for it.
              live = '';
              liveThinking = '';
            }
            break;
          }
          case 'message_update': {
            const changes = (event.payload as { changes?: unknown }).changes;
            if (Array.isArray(changes)) {
              for (const change of changes) {
                if (!change || typeof change !== 'object') continue;
                const type = (change as { type?: unknown }).type;
                // Providers that stream token by token surface `text_delta`;
                // pi collapses coarser streams into a whole `message` change.
                // Both must feed `live`, or the typing indicator only appears
                // for some providers.
                if (type === 'text_delta') {
                  const delta = (change as { delta?: unknown }).delta;
                  if (typeof delta === 'string') live += delta;
                } else if (type === 'thinking_delta') {
                  // pi streams reasoning as its own delta. Dropping it was why a
                  // thought appeared only when the message committed, alongside
                  // the answer.
                  const delta = (change as { delta?: unknown }).delta;
                  if (typeof delta === 'string') liveThinking += delta;
                } else if (type === 'text_start' || type === 'thinking_start') {
                  // pi opens a content block with a `block` carrying the text so
                  // far, then appends deltas. Without this a provider that sends
                  // the whole block at once (no deltas) showed nothing until the
                  // message committed.
                  const block = (change as { block?: unknown }).block;
                  const text = (block as { text?: unknown; thinking?: unknown })
                    ?.text;
                  const thinking = (block as { thinking?: unknown })?.thinking;
                  if (
                    (change as { type?: string }).type === 'text_start' &&
                    typeof text === 'string'
                  ) {
                    live = text;
                  }
                  if (
                    (change as { type?: string }).type === 'thinking_start' &&
                    typeof thinking === 'string'
                  ) {
                    liveThinking = thinking;
                  }
                } else if (type === 'message') {
                  const message = (change as { message?: unknown }).message;
                  const text = assistantText(message);
                  if (text) live = text;
                }
              }
            }
            break;
          }
          case 'run_start':
            running = true;
            break;
          case 'run_end':
            running = false;
            live = '';
            liveThinking = '';
            break;
          default:
            break;
        }
      }
      return { entries, live, liveThinking, running };
    }

    case 'end':
      return view;
  }
}

/**
 * Append unless an identical entry is already present.
 *
 * A reconnect replays a snapshot and then resumes batches, so the same commit
 * can be seen twice; without this the conversation grows duplicate bubbles.
 * Entries carry no id in this projection, and pi never writes two different
 * entries with the same kind, timestamp and body.
 */
function appendUnique(
  entries: TranscriptEntry[],
  entry: TranscriptEntry
): TranscriptEntry[] {
  const same = (a: TranscriptEntry, b: TranscriptEntry) =>
    a.kind === b.kind && a.timestamp === b.timestamp && bodyOf(a) === bodyOf(b);
  return entries.some((existing) => same(existing, entry))
    ? entries
    : [...entries, entry];
}

function bodyOf(entry: TranscriptEntry): string {
  switch (entry.kind) {
    case 'user':
    case 'assistant':
      return entry.text;
    case 'system':
      return entry.message;
    case 'tool-result':
      return entry.result;
    case 'reset':
      return entry.handoff ?? '';
  }
}

/** Fold a whole stream of frames; exposed for loaders and tests. */
export function applyFrames(
  view: AgentView,
  frames: readonly StreamFrame[]
): AgentView {
  return frames.reduce(applyFrame, view);
}
