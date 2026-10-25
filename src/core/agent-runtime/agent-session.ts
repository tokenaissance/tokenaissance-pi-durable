/**
 * AgentSession Durable Object — pi-durable hosted on a Durable Object.
 *
 * Layer: Frameworks & Drivers.
 *
 * One object per user (`idFromName(userId)`); conversations live inside it.
 *
 * What comes from the host (source-verified against `agents@0.28.0` and
 * `@earendil-works/pi-durable@1.1.0`):
 * - `PiHarness` (from `agents/harness/pi`) owns the transcript, task state
 *   machine, idempotent `operationId`s, fork and compaction, all in this
 *   object's SQLite under pi's own `pi_` table prefix.
 * - `PiHarness` is a `LifecycleCapability`: it needs an installed `Lifecycle`
 *   (from `agents/lifecycle`) to drive alarm wake-ups. Without it nothing runs.
 * - Client transport is *not* the host's job. `session.events()` hands us an
 *   `AgentEventStream` (a snapshot plus one batch per commit) and we turn it
 *   into a `ReadableStream` here.
 *
 * Why `ReadableStream` and not `AsyncIterable`: DO RPC cannot return an async
 * iterator, and the SSE route needs a stream it can pipe. Chunks stay typed as
 * `StreamFrame`, which RPC can structure-clone.
 */

import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle } from 'agents/lifecycle';
import { DurableObject } from 'cloudflare:workers';

import type {
  SessionSummary,
  StreamFrame,
  TranscriptEntry,
} from '@/modules/agent/domain';
import type { SessionGateway } from '@/modules/agent/ports';

import type { Env } from './env';
import { createWorkerModels, defaultModel } from './models';
import { ContainerExecutionEnv, type SandboxStub } from './sandbox-env';

export class AgentSession extends DurableObject<Env> {
  readonly harness: PiHarness;

  private lifecycle?: Lifecycle<Env>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    const models = createWorkerModels(env);
    const registry = createRegistry();
    // pi's own read / write / edit / bash. Their `replay` flags are pi's
    // (read + write safe, bash + edit unsafe), so an interrupted run surfaces
    // instead of silently re-executing a shell command.
    registry.install(CodingTools);

    // The object id *is* the user: the Worker addresses it with
    // `idFromName(userId)`, so the sandbox binding is derived, never stored.
    const userId = this.ctx.id.name ?? 'default';
    const sandbox = env.SANDBOX.getByName(userId) as unknown as SandboxStub;

    this.harness = new PiHarness({
      harness: ({ storage, context }) =>
        Harness.open(
          storage,
          {
            models,
            registry,
            // Tool execution lives in the Sandbox object, one workspace per
            // conversation. pi asks for the env per use, so this stays lazy.
            env: (target) =>
              new ContainerExecutionEnv(
                sandbox,
                String(target.conversationId),
                `sandbox:${userId}`
              ),
          },
          context
        ),
      defaults: { model: defaultModel(env) },
    });

    // `install` owns fetch/alarm/WebSocket dispatch for this object, which is
    // how an evicted object is woken to resume its own tasks.
    this.lifecycle = Lifecycle.install(this).use(this.harness);
  }

  // ── SessionGateway ───────────────────────────────────────────────────────

  async list(): Promise<SessionSummary[]> {
    const sessions = await this.harness.sessions.list();
    return sessions.map((info) => ({
      id: info.id,
      title: info.id,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      messageCount: 0,
    }));
  }

  async create(): Promise<{ id: string }> {
    const session = await this.harness.sessions.create();
    return { id: session.id };
  }

  async fork(fromId: string): Promise<{ id: string }> {
    const session = await this.harness.sessions.fork(fromId);
    return { id: session.id };
  }

  async submit(input: {
    sessionId: string;
    text: string;
    operationId: string;
    whenBusy?: 'followUp' | 'steer';
  }): Promise<{ accepted: boolean; operationId: string }> {
    const receipt = await this.harness.submit(input.text, {
      session: input.sessionId,
      operationId: input.operationId,
      whenBusy: input.whenBusy,
    });
    return { accepted: receipt.accepted, operationId: receipt.operationId };
  }

  async steer(input: {
    sessionId: string;
    text: string;
    operationId: string;
  }): Promise<{ accepted: boolean }> {
    // `steer` is per-session on the host and always joins the running work.
    const receipt = await this.harness
      .session(input.sessionId)
      .steer(input.text, {
        operationId: input.operationId,
      });
    return { accepted: receipt.accepted };
  }

  async abort(input: {
    sessionId: string;
    operationId?: string;
  }): Promise<boolean> {
    return this.harness.abort({
      session: input.sessionId,
      operationId: input.operationId,
    });
  }

  async messages(sessionId: string): Promise<TranscriptEntry[]> {
    const entries = await this.harness.messages({ session: sessionId });
    return entries.map(toTranscriptEntry);
  }

  async pending(sessionId: string): Promise<{ operationId: string }[]> {
    const pending = await this.harness.pending({ session: sessionId });
    return pending.map((item) => ({ operationId: item.operationId }));
  }

  async reset(sessionId: string, handoff?: string): Promise<void> {
    await this.harness.session(sessionId).reset(handoff);
  }

  async setModel(
    sessionId: string,
    model: { provider: string; id: string }
  ): Promise<void> {
    await this.harness.session(sessionId).setModel(model);
  }

  /**
   * The client's only stream source: the host snapshot, then one batch per
   * commit, then an `end` frame carrying the host's own `WatchEnd.reason`.
   *
   * Backpressure is the caller's job: a client that stops reading stops us at
   * the stream's high-water mark instead of filling memory.
   */
  async watch(sessionId: string): Promise<ReadableStream<StreamFrame>> {
    const events = await this.harness.session(sessionId).events();
    let closed = false;

    return new ReadableStream<StreamFrame>({
      start: (controller) => {
        controller.enqueue({
          kind: 'snapshot',
          data: {
            entries: events.snapshot.entries.map(toTranscriptEntry),
            usage: toUsage(events.snapshot.usage),
          },
        });

        const push = (frame: StreamFrame) => {
          if (closed) return;
          controller.enqueue(frame);
        };

        void events.start(async (batch) => {
          push({
            kind: 'batch',
            data: batch.map((event) => ({
              type: event.type === 'run_end' ? 'run_end' : 'entry_appended',
              payload: event,
            })),
          });
        });

        void events.closed.then((end) => {
          if (closed) return;
          closed = true;
          push({ kind: 'end', reason: toEndReason(end.reason) });
          controller.close();
        });
      },
      cancel: async () => {
        closed = true;
        await events.stop();
      },
    });
  }
}

/** pi entry → the flat transcript shape the UI renders. */
function toTranscriptEntry(entry: {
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

function toUsage(usage: unknown) {
  const value = (usage ?? {}) as Record<string, number>;
  const inputTokens = value.inputTokens ?? 0;
  const outputTokens = value.outputTokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: value.totalTokens ?? inputTokens + outputTokens,
  };
}

/**
 * Host `WatchEnd.reason` → our frame reason. `cancelled` is our own `abort()`;
 * `retired` means the host replaced the listener, so the client reconnects.
 */
type FrameEndReason = Extract<StreamFrame, { kind: 'end' }>['reason'];

function toEndReason(
  reason:
    | 'stopped'
    | 'cancelled'
    | 'session_closed'
    | 'retired'
    | 'listener_error'
): FrameEndReason {
  switch (reason) {
    case 'stopped':
    case 'cancelled':
      return 'stop';
    case 'session_closed':
      return 'session_closed';
    case 'retired':
      return 'retired';
    case 'listener_error':
      return 'error';
  }
}

/** Marker so the port and the DO agree on the surface this class implements. */
export type AgentSessionGateway = SessionGateway;
