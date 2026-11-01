/**
 * Folding stream frames into view state (Entities layer, pure).
 *
 * Shared by both sides on purpose: the Durable Object maps host entries into
 * `TranscriptEntry` for snapshots, and the browser maps `entry_appended`
 * events the same way. One function means the two never drift.
 */

import type {
  AgentSettings,
  CompactionStatus,
  InboxItem,
  SnapshotData,
  StreamEndReason,
  StreamFrame,
  ToolCall,
  ToolSlot,
  TranscriptEntry,
} from './session';
import type { StreamFailure } from './stream-failure';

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
   * back, which made Stop vanish while the agent was still working. A terminal
   * `end` clears it too (the page can no longer watch that run); a reconnect
   * reason leaves it alone.
   */
  running: boolean;
  /** The current tool round, rebuilt by a snapshot. */
  tools?: ToolSlot[];
  /** A retry the host has scheduled, with its error. */
  retry?: { at: number; error: string };
  /** A provider-side deferred response the host is polling. */
  deferred?: { pollAt: number };
  /**
   * Why the stream ended for good, when it did.
   *
   * The cached view keeps this so a remount shows the failure instead of
   * spinning forever. A new snapshot clears it; a reconnect (`rotate` / `lag` /
   * `host_lost` / `retired`) never sets it.
   */
  streamError?: string;
  /**
   * A refusal that was not a frame: the typed failure the transport (or the
   * transcript read) stopped on. `streamError` is the sentence to show; this is
   * what the page reasons about, so a missing conversation is not rendered as an
   * empty one.
   */
  streamFailure?: StreamFailure;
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
 * Structural mirror of the host snapshot event.
 *
 * The Durable Object passes its own object: `entries`, `generation.message` and
 * `usage` stay in the host's shape and are projected here. Declaring the shape
 * instead of importing pi-durable keeps this file in the Entities layer.
 */
export interface SnapshotSource {
  entries: ReadonlyArray<{
    kind: string;
    model?: unknown;
    data?: unknown;
  }>;
  run?: { inputs: readonly unknown[] };
  generation?: {
    attempt: number;
    message?: unknown;
    retry?: { at: number; error: string };
    deferred?: { pollAt: number };
  };
  tools?: readonly ToolSlot[];
  compactions?: readonly CompactionStatus[];
  inbox?: readonly InboxItem[];
  agent?: AgentSettings;
  usage?: unknown;
}

/** Host snapshot → the frame the client uses to rebuild its view. */
export function toSnapshotFrame(input: SnapshotSource): StreamFrame {
  const generation = input.generation;
  const message = generation?.message;
  const partial = message !== undefined ? assistantText(message) : undefined;
  const thinking = message !== undefined ? assistantThinking([message]) : '';

  const data: SnapshotData = {
    entries: input.entries.map(toTranscriptEntry),
    ...(input.run
      ? { run: { inputs: [...input.run.inputs].map(String) } }
      : {}),
    ...(generation
      ? {
          generation: {
            attempt: generation.attempt,
            ...(partial !== undefined ? { partial } : {}),
            ...(thinking ? { thinking } : {}),
            ...(generation.retry ? { retry: { ...generation.retry } } : {}),
            ...(generation.deferred
              ? { deferred: { ...generation.deferred } }
              : {}),
          },
        }
      : {}),
    ...(input.tools ? { tools: input.tools.map((slot) => ({ ...slot })) } : {}),
    ...(input.compactions
      ? {
          compactions: input.compactions.map((status) => ({
            ...status,
            ...(status.retry ? { retry: { ...status.retry } } : {}),
          })),
        }
      : {}),
    ...(input.inbox ? { inbox: input.inbox.map((item) => ({ ...item })) } : {}),
    ...(input.agent ? { agent: { ...input.agent } } : {}),
    ...(input.usage !== undefined ? { usage: toUsage(input.usage) } : {}),
  };

  return { kind: 'snapshot', data };
}

/**
 * The reasons that ask the client to reconnect into a fresh snapshot.
 *
 * `rotate` and `lag` are our transport policy. `host_lost` is the route saying
 * the host pipe died (an eviction or a deploy), and `retired` is the host
 * saying the document incarnation it watched is gone — the same event seen from
 * the other side. None of them is terminal: reconnecting is how the viewer
 * recovers.
 *
 * Every other reason is final: retrying would only replay the same failure.
 */
export function shouldReconnect(reason: string): boolean {
  return (
    reason === 'rotate' ||
    reason === 'lag' ||
    reason === 'host_lost' ||
    reason === 'retired'
  );
}

/** Bounded exponential backoff for a reconnect: 0.5s doubling to 8s. */
export function nextBackoff(attempt: number): number {
  const step = Math.max(0, Math.floor(attempt));
  return Math.min(8_000, 500 * 2 ** step);
}

/** What a terminal end says to the reader; reconnect reasons never set one. */
const TERMINAL_STREAM_ERROR: Record<StreamEndReason, string> = {
  stop: 'The stream stopped.',
  session_closed: 'This conversation is closed.',
  error: 'The stream ended unexpectedly.',
  timeout: 'The stream timed out.',
  rotate: '',
  lag: '',
  host_lost: '',
  retired: '',
};

/**
 * `UsageState` (`{models, tools}` buckets of pi Usage) → a conversation total.
 *
 * Mirrors the Durable Object's projection so a reconnect restores the same
 * number the page showed before it dropped.
 */
function toUsage(usage: unknown) {
  const state = (usage ?? {}) as {
    models?: Record<string, Record<string, number>>;
    tools?: Record<string, Record<string, number>>;
  };
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  for (const bucket of [state.models, state.tools]) {
    for (const entry of Object.values(bucket ?? {})) {
      inputTokens += Number(entry.input ?? 0);
      outputTokens += Number(entry.output ?? 0);
      totalTokens += Number(entry.totalTokens ?? 0);
      const cost = entry.cost as { total?: number } | undefined;
      costUsd += Number(cost?.total ?? 0);
    }
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens: totalTokens || inputTokens + outputTokens,
    ...(costUsd ? { costUsd } : {}),
  };
}

/**
 * One frame applied to the view.
 *
 * `snapshot` rebuilds from scratch (that is what makes reconnect safe),
 * `batch` appends, and `end` records a terminal failure and releases the
 * composer — the stream is closed by the caller, not by this reducer.
 */
export function applyFrame(view: AgentView, frame: StreamFrame): AgentView {
  switch (frame.kind) {
    case 'snapshot': {
      const generation = frame.data.generation;
      return {
        entries: frame.data.entries,
        live: generation?.partial ?? '',
        liveThinking: generation?.thinking ?? '',
        running: Boolean(frame.data.run),
        ...(frame.data.tools ? { tools: frame.data.tools } : {}),
        ...(generation?.retry ? { retry: generation.retry } : {}),
        ...(generation?.deferred ? { deferred: generation.deferred } : {}),
      };
    }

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
      // Spread the view so stream state a batch does not touch (the snapshot's
      // tool round, retry backoff, terminal error) survives the append.
      return { ...view, entries, live, liveThinking, running };
    }

    case 'end': {
      if (shouldReconnect(frame.reason)) return view;
      // The first terminal reason wins: a transport that fabricates `error`
      // after forwarding the host's own end must not overwrite it.
      if (view.streamError) return view;
      // A terminal end also releases the composer. The run may still exist on the
      // host, but this page can no longer watch it, so offering Stop would be an
      // action whose outcome the page could not show. `streamError` keeps the
      // reason visible; a reconnect's snapshot rebuilds both fields.
      return {
        ...view,
        running: false,
        streamError: TERMINAL_STREAM_ERROR[frame.reason],
      };
    }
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

/**
 * Record a terminal refusal in the view.
 *
 * It ends whatever this page believed was running (the stream is gone, so the
 * next frame will never arrive) and keeps the sentence visible. A later
 * snapshot rebuilds the view from scratch and clears it, which is the only way
 * back: the refusal itself is final.
 */
export function applyStreamFailure(
  view: AgentView,
  failure: StreamFailure
): AgentView {
  return {
    ...view,
    running: false,
    streamError: failure.message,
    streamFailure: failure,
  };
}

/**
 * Whether the server said this conversation does not exist (or was removed).
 *
 * A foreign id and a removed conversation are both final, and both must not be
 * rendered as "an empty conversation you can talk to": the composer would post
 * into a route that will answer 404.
 */
export function conversationMissing(view: AgentView): boolean {
  return (
    view.streamFailure?.kind === 'not_found' ||
    view.streamFailure?.kind === 'gone'
  );
}

/**
 * Whether the page should show its "ask the agent" placeholder.
 *
 * Extracted from the page so the empty state has one definition: a refusal is
 * not an empty conversation, and neither is one that already has text.
 */
export function showsEmptyConversation(view: AgentView): boolean {
  return view.entries.length === 0 && !view.live && !view.streamError;
}
