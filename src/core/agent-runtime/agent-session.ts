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

import { logAgent } from '@/server/agent/telemetry';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle } from 'agents/lifecycle';
import { DurableObject } from 'cloudflare:workers';

import {
  toTranscriptEntry,
  type SessionSummary,
  type StreamFrame,
  type TranscriptEntry,
  type Usage,
} from '@/modules/agent/domain';
import { checkConversationCap } from '@/modules/agent/domain/limits';
import { deriveTitle } from '@/modules/agent/domain/title';
import type { SessionGateway } from '@/modules/agent/ports';

import { sandboxName } from './addressing';
import type { Env } from './env';
import { createWorkerModels, defaultModel } from './models';
import { performRemoval, removalRefusal } from './removal';
import { ContainerExecutionEnv, type SandboxStub } from './sandbox-env';
import { createFetchUrlTool } from './tools/fetch-url';
import { createReadImageTool } from './tools/read-image';
import { isWorkspaceFull, WorkspaceFullError } from './workspace-backup';

export class AgentSession extends DurableObject<Env> {
  readonly harness: PiHarness;

  private lifecycle?: Lifecycle<Env>;

  /** The conversation's container handle, for the paths that outlive a run. */
  private readonly sandboxFor: (sessionId: string) => SandboxStub;
  /** The user this object belongs to; set from its own id, never from a request. */
  private readonly userId: string;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    const models = createWorkerModels(env);
    const registry = createRegistry();
    // pi's own read / write / edit / bash. None of them declares `replay`, and
    // pi defaults an undeclared tool to `unsafe` (pi-durable 1.1.0,
    // `harness/tool.js`: `replay: tool.replay ?? "unsafe"`) — so an interrupted
    // call surfaces as "may have partially run" rather than being re-executed.
    // This comment said "read + write safe" until a scene audit checked the
    // installed package; every earlier drawing repeated it.
    registry.install(CodingTools);
    // pi's `read` refuses images; this one hands the picture to the model, which is
    // what makes "show me the image" answerable without printing bytes.
    registry.install({ name: 'read-image', tools: [createReadImageTool()] });
    // Reading a JavaScript-rendered page: `curl` in the sandbox cannot, and the
    // binding is the credential (no API token in the Worker).
    if (env.BROWSER) {
      registry.install({
        name: 'fetch-url',
        tools: [createFetchUrlTool(env.BROWSER)],
      });
    }

    // The object id *is* the user: the Worker addresses it with
    // `idFromName(userId)`, so the sandbox binding is derived, never stored.
    //
    // The sandbox is addressed by **conversation**, not by user: one container per
    // conversation, so a workspace cannot be seen by another conversation and the
    // files a run leaves behind belong to exactly one transcript.
    //
    // The conversation id alone is not enough to name one: pi counts conversations
    // per user store, so every user has a "1" and a "7". See `addressing.ts` — the
    // bare name made eleven dev accounts share one container.
    this.userId = this.ctx.id.name ?? 'default';
    this.sandboxFor = (sessionId: string) =>
      env.SANDBOX.getByName(
        sandboxName(this.userId, sessionId)
      ) as unknown as SandboxStub;

    this.harness = new PiHarness({
      harness: ({ storage, context }) =>
        Harness.open(
          storage,
          {
            models,
            registry,
            // Tool execution lives in the Sandbox object, one workspace per
            // conversation. pi asks for the env per use, so this stays lazy.
            // pi asks per use, so the container is resolved per conversation.
            env: (target) =>
              new ContainerExecutionEnv(
                this.sandboxFor(String(target.conversationId)),
                sandboxName(this.userId, String(target.conversationId)),
                `sandbox:${sandboxName(this.userId, String(target.conversationId))}`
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

  /**
   * Session list with real titles and timestamps.
   *
   * pi's own `PiSessionInfo` only carries `id`, `parent` and `busy` — it has no
   * title and no timestamps, and the host exposes no conversation listing beyond
   * that. So each conversation's transcript is read and folded here.
   *
   * Cost: one transcript read per conversation, on a list the UI shows ten at a
   * time. Reading them in parallel keeps it one round-trip deep; if a user ever
   * accumulates hundreds of sessions this becomes the place to cache a summary
   * (e.g. maintain a `pi_summaries` document on commit) rather than read them
   * all on every list.
   */
  async list(): Promise<SessionSummary[]> {
    let sessions = await this.harness.sessions.list();
    // Usage is cached per conversation while it streams (see `watch`): the host
    // publishes it only on the event stream, and `list` must not open one stream
    // per row to read it.
    const created = await this.ctx.storage.list<number>({ prefix: 'created:' });
    const archived = await this.ctx.storage.list<number>({
      prefix: 'deleted:',
    });
    // Archived conversations stay in pi's tables but leave the user's list.
    sessions = sessions.filter((info) => !archived.has(`deleted:${info.id}`));
    const summaries = await Promise.all(
      sessions.map(async (info) => {
        const records = await this.harness.messages({ session: info.id });
        const entries = records.map(toTranscriptEntry);
        // Every assistant message carries the usage of the response that produced
        // it, so a conversation's spend is derivable from its own entries. The
        // earlier version cached usage from the event stream, which meant a
        // conversation nobody watched reported nothing.
        const usage = usageOfEntries(entries);
        const firstUser = entries.find((entry) => entry.kind === 'user');
        const latest = entries[entries.length - 1];
        // Recorded when the object created the conversation; the transcript is
        // empty until the first prompt, and 1970 would sort it last.
        const bornAt = created.get(`created:${info.id}`);
        const fallbackTime = new Date(bornAt ?? 0).toISOString();
        return {
          id: info.id,
          // A conversation with no user message yet is still worth listing; its
          // id is the only handle the UI has.
          title: firstUser?.text ? deriveTitle(firstUser.text) : info.id,
          createdAt: entries[0]?.timestamp ?? fallbackTime,
          updatedAt: latest?.timestamp ?? fallbackTime,
          // Turns the user actually had: tool results and reset markers are not
          // messages in the conversation-list sense.
          messageCount: entries.filter(
            (entry) => entry.kind === 'user' || entry.kind === 'assistant'
          ).length,
          ...(usage.totalTokens > 0 ? { usage } : {}),
        };
      })
    );
    // Newest first: the list is a "continue where you left off" surface.
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Remove a conversation from the list.
   *
   * pi-durable exposes no delete: `PiSessions` has get/create/fork/list, and a
   * conversation's rows live in pi's own tables. Actually erasing them would mean
   * cascading deletes across nine tables whose shape is pi's to change, so this
   * archives instead — the conversation disappears from `list()` and cannot be
   * resumed from the UI, while its transcript stays in the object's SQLite.
   *
   * That retention is a real limitation, not a detail: it is written down in
   * docs/DEPLOY_AGENT.md so nobody promises a user their data is gone.
   */
  /**
   * Remove a conversation, unless it is mid-run.
   *
   * `false` means "busy": removing it would dispose the container under the running
   * task, so the caller is told to stop it first instead of silently killing work.
   */
  /**
   * The name a conversation is addressed by outside this object: its Sandbox
   * object and its R2 prefix. Derived from this object's own user, so a request
   * cannot choose which user's namespace it lands in.
   */
  private workspaceName(sessionId: string): string {
    return sandboxName(this.userId, sessionId);
  }

  async remove(sessionId: string): Promise<boolean> {
    // The decision is a pure function so it can be tested without a Durable Object.
    if (
      removalRefusal(await this.harness.sessions.list(), sessionId) === 'busy'
    ) {
      return false;
    }

    const sandbox = this.sandboxFor(sessionId);
    await performRemoval(
      sessionId,
      {
        markDeleted: () =>
          this.ctx.storage.put(`deleted:${sessionId}`, Date.now()),
        removeBackup: () => sandbox.removeBackup(this.workspaceName(sessionId)),
        dispose: () => sandbox.dispose(),
      },
      (event, data) => logAgent(event, data)
    );
    return true;
  }

  /**
   * Erase this account's agent data.
   *
   * The host has no delete for a conversation, so `remove` archives. This does the
   * other thing, and it is the only path that does: the R2 prefix of every
   * conversation is deleted while the ids are still readable, then the object's
   * storage is cleared — pi's nine tables, the `deleted:`/`created:`/`usage:` keys,
   * everything. What is left is a Durable Object with an empty disk, which is what
   * "delete my data" has to mean.
   *
   * Refused while a conversation is running: wiping storage under a live task would
   * leave the model writing into a database that no longer exists.
   */
  async purge(): Promise<{ conversations: number } | false> {
    let sessions: Awaited<ReturnType<typeof this.harness.sessions.list>>;
    try {
      sessions = await this.harness.sessions.list();
    } catch (error) {
      // A retried deletion: the first attempt already wiped this object, and the
      // harness that is still open holds a handle to tables that no longer exist
      // ("no such table: pi_conversations"). Nothing is left to enumerate — but the
      // caller must still succeed, or an account deleted up to the database step
      // can never be deleted from.
      logAgent('session.purge_already_erased', {
        reason: error instanceof Error ? error.message : String(error),
      });
      sessions = [];
    }
    if (sessions.some((info) => info.busy)) return false;

    for (const info of sessions) {
      // Before the wipe: after it the ids are unrecoverable.
      await this.sandboxFor(info.id)
        .removeBackup(this.workspaceName(info.id))
        .catch((error: unknown) => {
          logAgent('session.backup_remove_failed', {
            sessionId: info.id,
            reason: error instanceof Error ? error.message : String(error),
          });
        });
      await this.sandboxFor(info.id)
        .dispose()
        .catch((error: unknown) => {
          logAgent('session.sandbox_dispose_failed', {
            sessionId: info.id,
            reason: error instanceof Error ? error.message : String(error),
          });
        });
    }

    const conversations = sessions.length;
    await (
      this.ctx.storage as unknown as { deleteAll(): Promise<void> }
    ).deleteAll();
    return { conversations };
  }

  /** The build this instance is running — see SessionGateway.runtime(). */
  async runtime(): Promise<{ version: string }> {
    return { version: this.env.CF_VERSION_METADATA?.id ?? 'unknown' };
  }

  async create(): Promise<{ id: string }> {
    // Bounded growth: archived conversations keep their rows (no host delete), so
    // the live count is what the cap can act on.
    const archivedBefore = await this.ctx.storage.list<number>({
      prefix: 'deleted:',
    });
    const live = (await this.harness.sessions.list()).filter(
      (info) => !archivedBefore.has(`deleted:${info.id}`)
    );
    const cap = checkConversationCap(live.length);
    if (!cap.allowed) {
      throw new Error(
        `Conversation limit reached (${cap.limit}). Delete a conversation to start a new one.`
      );
    }

    const session = await this.harness.sessions.create();
    // A conversation has no entries yet, and pi's session info carries no
    // timestamps, so without this an empty session derives 1970 for both times
    // and sorts to the bottom of the list.
    await this.ctx.storage.put(`created:${session.id}`, Date.now());
    return { id: session.id };
  }

  async fork(fromId: string): Promise<{ id: string }> {
    const session = await this.harness.sessions.fork(fromId);
    return { id: session.id };
  }

  /**
   * Per-user budget, counted inside the object.
   *
   * The route-level `enforceMinIntervalRateLimit` is an in-isolate map, and on
   * edge two requests land on different isolates with different empty maps — a
   * burst of submissions all returned 202 there. This object *is* the user (one
   * per user id), so a timestamp kept here is global for that user regardless of
   * which isolate served the request.
   *
   * The read-then-write is safe because a Durable Object runs one request at a
   * time; concurrent calls queue on the object, not inside it.
   */
  async claimQuota(
    kind: string,
    intervalMs: number
  ): Promise<{ allowed: boolean; retryAfterSeconds?: number }> {
    const key = `quota:${kind}`;
    const now = Date.now();
    const last = await this.ctx.storage.get<number>(key);
    if (typeof last === 'number') {
      const elapsed = now - last;
      if (elapsed >= 0 && elapsed < intervalMs) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((intervalMs - elapsed) / 1000)
          ),
        };
      }
    }
    await this.ctx.storage.put(key, now);
    return { allowed: true };
  }

  async submit(input: {
    sessionId: string;
    text: string;
    operationId: string;
    whenBusy?: 'followUp' | 'steer';
  }): Promise<{ accepted: boolean; operationId: string }> {
    // The container's disk does not survive a sleep, so the previous run's files are
    // copied back before this one starts. It is a no-op when the workspace still has
    // files (a warm container) or when this conversation has never written anything.
    await this.sandboxFor(input.sessionId)
      .syncDown(this.workspaceName(input.sessionId))
      .catch((error: unknown) => {
        logAgent('session.backup_restore_failed', {
          sessionId: input.sessionId,
          reason: error instanceof Error ? error.message : String(error),
        });
      });

    // A workspace that has filled the disk cannot run anything useful, and the failure would
    // surface as a random command error. Refuse the prompt with the number instead.
    const bytes = await this.sandboxFor(input.sessionId)
      .workspaceBytes(this.workspaceName(input.sessionId))
      .catch(() => 0);
    await this.ctx.storage.put(`workspace-bytes:${input.sessionId}`, bytes);
    if (isWorkspaceFull(bytes)) {
      logAgent('session.workspace_full', {
        sessionId: input.sessionId,
        bytes,
      });
      throw new WorkspaceFullError(bytes);
    }

    const receipt = await this.harness.submit(input.text, {
      session: input.sessionId,
      operationId: input.operationId,
      whenBusy: input.whenBusy,
    });
    // Settle when *this run* ends, not when a spectator happens to be watching:
    // the earlier hook lived in `watch()`, so a prompt submitted through the API
    // (or with the tab closed) was never charged.
    (this.ctx as unknown as { waitUntil(p: Promise<unknown>): void }).waitUntil(
      this.settleWhenDone(input.sessionId, receipt.operationId)
    );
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
    const aborted = await this.harness.abort({
      session: input.sessionId,
      operationId: input.operationId,
    });
    // pi's abort stops the model, and its `ExecutionEnv` gives a running command no
    // signal to observe (a timeout, not a cancellation), so a `bash` already in the
    // container would keep going until its own 30 s expires. Stopping the run has to
    // stop the command, or the user is told "stopped" while `npm build` still runs.
    await this.sandboxFor(input.sessionId)
      .killAll(this.workspaceName(input.sessionId))
      .catch((error: unknown) => {
        logAgent('session.abort_kill_failed', {
          sessionId: input.sessionId,
          reason: error instanceof Error ? error.message : String(error),
        });
      });
    return aborted;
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
   * The frames are encoded here rather than at the route, because this value
   * crosses an RPC boundary and RPC streams bytes, not objects: a plain
   * `ReadableStream<StreamFrame>` type-checks and then fails at runtime with
   * "Draining read encountered a value that cannot be converted to bytes".
   * Encoding to SSE text keeps the route a pure pipe, which is what the design
   * drawing calls the adapter.
   */
  /**
   * Wait for the session to go idle, then settle.
   *
   * `wait()` resolves when the current turn finishes, which is exactly when the
   * assistant entry carrying usage is committed. No stream subscription is
   * involved, so this works for an API client and for a closed tab.
   */
  private async settleWhenDone(
    sessionId: string,
    operationId: string
  ): Promise<void> {
    try {
      await this.harness.session(sessionId).wait(operationId);
    } catch {
      // A failed run still spent tokens; settle on what the transcript shows.
    }
    await this.settleRun(sessionId);
    // The run is over and the conversation is quiet: this is the cheapest moment to copy
    // the workspace out, and the only one where the files cannot change mid-walk.
    const bytes = await this.sandboxFor(sessionId)
      .workspaceBytes(this.workspaceName(sessionId))
      .catch(() => null);
    if (bytes !== null) {
      await this.ctx.storage.put(`workspace-bytes:${sessionId}`, bytes);
      logAgent('session.workspace_size', { sessionId, bytes });
    }
    await this.sandboxFor(sessionId)
      .syncUp(this.workspaceName(sessionId))
      .then((result) => {
        // A backup that copied nothing is a fact worth having: `no-binding`,
        // `collect-failed` and `empty-workspace-kept-backup` are three different
        // faults and, without this, all three were silent.
        if (result.files === 0) {
          logAgent('session.backup_skipped', {
            sessionId,
            reason: result.reason ?? 'no-files',
            skipped: result.skipped.slice(0, 5).join(','),
            skippedCount: result.skipped.length,
          });
        }
      })
      .catch((error: unknown) => {
        logAgent('session.backup_failed', {
          sessionId,
          reason: error instanceof Error ? error.message : String(error),
        });
      });
    await this.ctx.storage.put(`settled-op:${operationId}`, Date.now());
  }

  /**
   * Charge the tokens a finished run actually spent.
   *
   * Credits are reserved per prompt at submit time; the difference between the
   * reservation and the real cost is settled here, when the run ends and the
   * assistant entry with its usage is committed.
   *
   * Idempotent by construction: the watermark is the conversation's total token
   * count, so a second `run_end` (a reconnect replays events) finds a zero delta.
   * The DO cannot write the credit tables — modules own them — so it calls the
   * Worker back over a self service binding with a shared secret.
   */
  private async settleRun(sessionId: string): Promise<void> {
    const self = this.env.SELF;
    const secret = this.env.AGENT_SETTLE_SECRET;
    if (!self || !secret) return;

    const records = await this.harness.messages({ session: sessionId });
    const total = usageOfEntries(records.map(toTranscriptEntry)).totalTokens;
    const key = `settled:${sessionId}`;
    const settled = (await this.ctx.storage.get<number>(key)) ?? 0;
    const delta = total - settled;
    if (delta <= 0) return;
    await this.ctx.storage.put(key, total);

    const userId = this.ctx.id.name ?? 'default';
    // `DurableObjectState.waitUntil` exists at runtime; the bundled type omits it.
    (this.ctx as unknown as { waitUntil(p: Promise<unknown>): void }).waitUntil(
      self
        .fetch('https://settle.internal/api/agent/settle', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-agent-settle': secret,
          },
          body: JSON.stringify({ userId, sessionId, tokens: delta }),
        })
        .catch(() => {})
    );
  }

  async watch(sessionId: string): Promise<ReadableStream<Uint8Array>> {
    const events = await this.harness.session(sessionId).events();
    const encoder = new TextEncoder();
    let closed = false;

    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        const push = (frame: StreamFrame) => {
          if (closed) return;
          controller.enqueue(
            encoder.encode(
              `event: ${frame.kind}\ndata: ${JSON.stringify(frame)}\n\n`
            )
          );
        };

        const snap = events.snapshot;
        push({
          kind: 'snapshot',
          data: {
            entries: snap.entries.map(toTranscriptEntry),
            // Everything below is what a reconnect cannot rebuild otherwise:
            // a client that only got `entries` cannot show that a turn is still
            // running, which attempt it is on, or the text already streamed.
            ...(snap.run
              ? { run: { inputs: [...snap.run.inputs].map(String) } }
              : {}),
            ...(snap.generation
              ? {
                  generation: {
                    attempt: snap.generation.attempt,
                    ...(snap.generation.message
                      ? { partial: assistantTextOf(snap.generation.message) }
                      : {}),
                    ...(snap.generation.retry
                      ? { retry: snap.generation.retry }
                      : {}),
                    ...(snap.generation.deferred
                      ? { deferred: snap.generation.deferred }
                      : {}),
                  },
                }
              : {}),
            usage: toUsage(snap.usage),
          },
        });

        void events.start(async (batch) => {
          if (batch.some((event) => event.type === 'run_end')) {
            void this.settleRun(sessionId);
          }
          push({
            kind: 'batch',
            data: batch.map((event) => ({
              // The host discriminator goes through untouched; the reducer
              // on the client only acts on the types it knows.
              type: event.type,
              payload: event,
            })),
          });
        });

        void events.closed.then((end) => {
          if (closed) return;
          push({ kind: 'end', reason: toEndReason(end.reason) });
          closed = true;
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
/** Text of an in-flight assistant message (the snapshot's partial). */
function assistantTextOf(message: unknown): string {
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

/**
 * Sum the usage recorded on a conversation's assistant entries.
 *
 * `toTranscriptEntry` already lifts pi-ai's per-message `usage` (input, output,
 * totalTokens, cost.total) onto the entry, so this is a sum over the projection we
 * are building anyway. Reading the raw records instead was wrong: pi's entries are
 * `{ kind, model }`, where `model` is the message array — there is no `role` or
 * `usage` on the record itself, which silently summed to zero.
 */
function usageOfEntries(entries: TranscriptEntry[]): Usage {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  for (const entry of entries) {
    if (entry.kind !== 'assistant' || !entry.usage) continue;
    inputTokens += entry.usage.inputTokens;
    outputTokens += entry.usage.outputTokens;
    totalTokens += entry.usage.totalTokens;
    costUsd += entry.usage.costUsd ?? 0;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens: totalTokens || inputTokens + outputTokens,
    ...(costUsd ? { costUsd } : {}),
  };
}

/**
 * Sum the conversation's usage.
 *
 * The stream reports `UsageState` — `{ models: {…}, tools: {…} }`, each value a
 * `Usage` with `input`/`output`/`cacheRead`/`cacheWrite`/`totalTokens`.
 * pi-durable's bare `Harness.usage(context)` returns this same structure as a
 * session-wide total, but it is not reachable through the `agents` wrapper, and
 * it would not be per conversation anyway. Reading flat `inputTokens` off the
 * nested shape silently produced zeros, so usage always displayed as 0.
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
