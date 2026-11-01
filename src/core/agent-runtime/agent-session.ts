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
import { getWorkspace, type WorkspaceSource } from '@cloudflare/computer';
import {
  createRegistry,
  Harness,
  UsageDoc,
  type Cursor,
  type Extension,
  type ConversationId as PiConversationId,
  type Registry,
} from '@earendil-works/pi-durable';
import { CodingTools, createBashTool } from '@earendil-works/pi-durable/tools';
import { PiHarness, type PiHarnessContext } from 'agents/harness/pi';
import { Lifecycle } from 'agents/lifecycle';
import { DurableObject } from 'cloudflare:workers';

import {
  ArchivedConversationError,
  SubagentConversationError,
  subtreeTokens,
  toSnapshotFrame,
  toTranscriptEntry,
  type SessionSummary,
  type StreamFrame,
  type TranscriptEntry,
  type Usage,
} from '@/modules/agent/domain';
import { checkConversationCap } from '@/modules/agent/domain/limits';
import {
  SUBAGENT_SCAN_MAX_PAGES,
  SUBAGENT_SCAN_PAGE_SIZE,
} from '@/modules/agent/domain/subagent';
import { deriveTitle } from '@/modules/agent/domain/title';
import type {
  QuotaKind,
  SessionGateway,
  SettleIntent,
  SettlePort,
  SettleResult,
} from '@/modules/agent/ports';

import { sandboxName, workspaceName } from './addressing';
import type { Env } from './env';
import type { ExecEgressExports } from './exec-worker';
import { createWorkerModels, defaultModel } from './models';
import { performRemoval, removalRefusal } from './removal';
import { ContainerExecutionEnv, type SandboxStub } from './sandbox-env';
import { SettleDrainer } from './settle-drainer';
import { createSettlePort } from './settle-port';
import { execToolExtension } from './tools/exec';
import { createFetchUrlTool } from './tools/fetch-url';
import { createReadImageTool } from './tools/read-image';
import { createSubagentTool } from './tools/subagent';
import { isFreshWorkspaceError } from './workspace';
import { isWorkspaceFull, WorkspaceFullError } from './workspace-backup';
import {
  exportWorkspace as writeWorkspaceExport,
  type ExportResult,
} from './workspace-export';
import { importedKey, importWorkspace } from './workspace-import';
import { WorkspaceToolbox, workspaceToolExtension } from './workspace-tools';

/**
 * The durable half of "this run has not been priced yet".
 *
 * `submit` writes it before the run's settlement is handed to `waitUntil`, so an
 * eviction between `run_end` and the intent write leaves something startup can
 * find. It carries the inputs the lost `settleWhenDone` needed, because after an
 * eviction nothing else remembers them.
 */
interface SettlePending {
  sessionId: string;
  reserved: number;
  /** True when the prompt was free by configuration; recovery must keep it. */
  freeRun: boolean;
}

/**
 * A teardown `remove` still owes: its tombstone is written, but the R2 prefix or
 * the container may remain. Like `SettlePending`, it is durable before the work
 * that can be lost, so startup can finish what the request path could not.
 */
interface PurgePending {
  sessionId: string;
}

/**
 * A workspace this object has ever used, keyed by backup name.
 *
 * Written by the first flagged turn (or, for a conversation used before marker
 * tracking, re-asserted on the first flagged submit). It is deliberately
 * independent of the live flag and of the `WORKSPACE` binding:
 *
 * - `purge`/`remove` read it to refuse reporting a workspace erased that they
 *   cannot reach (a rollback leaves exactly this pair: marker, no binding).
 * - `settleWhenDone` reads it to keep the R2 copy current after the flag was
 *   turned off — a flag flip must not strand the files already written.
 */
interface WorkspaceUsed {
  sessionId: string;
  at: number;
}

/**
 * A workspace export still owed for a conversation.
 *
 * Written before the run can write files (and again when the turn settles), and
 * deleted only by a pass that skipped nothing. It carries the conversation so
 * startup recovery can rebuild the backup name from storage alone.
 */
interface ExportPending {
  sessionId: string;
  at: number;
}

/** `workspace-used:` — this conversation has a workspace with (or that had) files. */
function workspaceUsedKey(name: string): string {
  return `workspace-used:${name}`;
}

/** `export-pending:` — the R2 copy of this conversation's workspace is owed. */
function exportPendingKey(name: string): string {
  return `export-pending:${name}`;
}

/**
 * The last `exec` gate the request path evaluated.
 *
 * A Durable Object can be evicted between two tool calls of the same run; on
 * restart there is no `submit` to re-evaluate the config, so the tool set is
 * rebuilt from this key. The next prompt re-evaluates and overwrites it.
 */
const EXEC_ALLOWED_KEY = 'exec-allowed';

/**
 * The last `computer` gate the request path evaluated, for the same reason:
 * an evicted object must rebuild the workspace file tools before a resumed run
 * calls one, and there is no `submit` on the startup path.
 */
const COMPUTER_ALLOWED_KEY = 'computer-allowed';

/**
 * What a flagged user keeps from `CodingTools`: only `bash`, which still runs in
 * the conversation's container. `read`/`write`/`edit` come from the workspace,
 * and `ls`/`find`/`grep`/`delete` are added by the workspace extension.
 */
const ContainerTools: Extension = {
  name: 'coding-container',
  tools: [createBashTool()],
};

export class AgentSession extends DurableObject<Env> implements SessionGateway {
  readonly harness: PiHarness;

  /**
   * How a finished run's intent leaves the object. Public and mutable so a test
   * can substitute a counting port; the constructor picks the binding-backed one.
   */
  public settlePort: SettlePort;

  private lifecycle?: Lifecycle<Env>;
  private readonly settleDrainer: SettleDrainer;
  /**
   * The tool registry. Kept on the instance because `exec` is installed and
   * removed per prompt — pi reads a fresh snapshot when a run starts.
   */
  private readonly registry: Registry;
  /** The `exec` extension currently installed, if any. */
  private execExtension?: Extension;
  /** The gate the last prompt's request path evaluated. Default off. */
  private execAllowed = false;

  /**
   * The workspace file tools, when this deployment binds `WORKSPACE`. Absent
   * when it does not: a half-wired Worker keeps today's container tools.
   */
  private readonly workspaceTools?: WorkspaceToolbox;
  /** The workspace extension currently installed, if any. */
  private workspaceExtension?: Extension;
  /** The effective `computer` gate (flag + allowlist + binding). Default off. */
  private computerAllowed = false;
  /** Whether `CodingTools` has been swapped for the bash-only container set. */
  private containerToolsInstalled = false;
  /** `computer.binding_missing` is a configuration fact, not a per-prompt event. */
  private computerBindingMissingLogged = false;
  /**
   * One tail promise per conversation, so `remove` cannot run between
   * `submit`'s archived check and its restore.
   */
  private readonly conversationChains = new Map<string, Promise<unknown>>();

  /** The conversation's container handle, for the paths that outlive a run. */
  private readonly sandboxFor: (sessionId: string) => SandboxStub;
  /** The user this object belongs to; set from its own id, never from a request. */
  private readonly userId: string;

  /**
   * pi's background `Context`, captured where the harness factory receives it.
   *
   * Every pi transaction takes a chord `Context`, and pi does not re-export the
   * type or its constructors. The harness is opened with the background context
   * — the one that never cancels — so settlement (an object-started read, not a
   * tool call) keeps it and passes it back. Storing the instance is the same
   * thing `agents/harness/pi` does with its own background context.
   */
  private harnessContext?: PiHarnessContext['context'];

  /**
   * Which conversation's container and workspace a conversation works in.
   *
   * A subagent child shares its parent's workspace, or it would start in an
   * empty container and see none of the files. The durable answer is the
   * `subagent:<id>` key; this map only saves the storage read on the hot path
   * (`env` is built per tool execution). A conversation is never re-parented,
   * so a cached entry cannot go stale.
   */
  private readonly workspaceOwners = new Map<string, string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    const models = createWorkerModels(env);
    const registry = createRegistry();
    this.registry = registry;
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
    // Delegation. The tool is an adapter over what pi already supports: a
    // conversation owned by a task. The host half (the marker, and which
    // workspace a child runs in) stays in this object.
    registry.install({
      name: 'subagent',
      tools: [
        createSubagentTool({
          isSubagent: (conversationId) =>
            this.isSubagentConversation(conversationId),
          adoptChild: (childId, parentId) =>
            this.adoptSubagent(childId, parentId),
        }),
      ],
    });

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

    // One workspace object per conversation, named `ws:<userId>:<conversation>`
    // (addressing.ts). The client is dialled lazily by the first file tool call
    // and cached there; a subagent child resolves to its parent through
    // `workspaceConversation` before a name is derived. Without the binding the
    // box is absent, which is what keeps the unflagged path exactly as it was.
    const workspaceBinding = env.WORKSPACE;
    this.workspaceTools = workspaceBinding
      ? new WorkspaceToolbox({
          env,
          userId: this.userId,
          workspaceConversation: (conversationId) =>
            this.workspaceConversation(conversationId),
          openWorkspace: (name) =>
            getWorkspace(
              workspaceBinding.getByName(name) as unknown as WorkspaceSource
            ),
        })
      : undefined;

    this.harness = new PiHarness({
      harness: ({ storage, context }) => {
        // Kept for settlement's child-usage read; see `harnessContext`.
        this.harnessContext = context;
        return Harness.open(
          storage,
          {
            models,
            registry,
            // Tool execution lives in the Sandbox object, one workspace per
            // conversation. pi asks for the env per use, so this stays lazy.
            //
            // The id pi passes is the *running* conversation's. A subagent child
            // must not get a container named after itself: that container has
            // never been started, so every read would be empty and the child
            // would write into a workspace the parent cannot see. The workspace
            // owner is the parent for a child, and `sandboxName` is applied to
            // that owner — the only place a container name is derived.
            env: async (target) => {
              const workspace = await this.workspaceConversation(
                String(target.conversationId)
              );
              const name = sandboxName(this.userId, workspace);
              return new ContainerExecutionEnv(
                this.sandboxFor(workspace),
                name,
                `sandbox:${name}`
              );
            },
          },
          context
        );
      },
      defaults: { model: defaultModel(env) },
    });

    // Settlement rides the same Lifecycle alarm as the harness: a failed charge
    // survives eviction instead of disappearing with a `waitUntil`.
    this.settlePort = createSettlePort(this.env);
    this.settleDrainer = new SettleDrainer({
      flush: (operationId) => this.flushSettleIntent(operationId),
      list: () => this.listSettleIntents(),
      drop: (operationId) => this.dropSettleIntent(operationId),
      recoverPending: () => this.reconcileSettlePending(),
    });

    // `install` owns fetch/alarm/WebSocket dispatch for this object, which is
    // how an evicted object is woken to resume its own tasks and retry a
    // settlement the request path did not accept.
    this.lifecycle = Lifecycle.install(this)
      .use(this.harness)
      .use(this.settleDrainer);
  }

  /**
   * Install or remove the `exec` tool for the prompt that is about to run.
   *
   * The decision is not taken here. The request path knows the signed-in user
   * and can read the config table; this object cannot (its `env` has the D1
   * binding but the config service reaches bindings through the request
   * isolate). So `submit` carries the boolean the route computed, and this
   * method is the only place the registry changes.
   *
   * Installing before `harness.submit` matters: pi snapshots the registry when
   * the run starts, so a tool installed afterwards is invisible to that run.
   * Re-running with the gate on replaces the extension by name; with it off the
   * extension is removed rather than left behind answering "not enabled".
   *
   * The decision is also written to storage, because an eviction in the middle
   * of a run re-creates the object without a `submit`: `onStart` reads it back
   * so a resumed tool call still finds its tool. The next prompt re-evaluates
   * the gate and removes it if the account lost it.
   */
  private async setExecAllowed(allowed: boolean): Promise<void> {
    const changed = this.execAllowed !== allowed;
    this.execAllowed = allowed;
    // With the workspace installed, `exec` is one of its tools (phase 2): the
    // legacy loader path must not also register a tool with that name.
    const extension = this.computerAllowed
      ? null
      : execToolExtension(this.env, {
          env: this.env,
          // `ctx.exports` is how the loaded worker reaches the egress gateway;
          // a service binding back to this Worker deadlocks the response body.
          exports: this.ctx.exports as unknown as ExecEgressExports,
          allowed: () => this.execAllowed,
        });

    if (!extension) {
      if (this.execExtension) {
        this.registry.uninstall(this.execExtension);
        this.execExtension = undefined;
      }
    } else {
      this.execExtension = extension;
      this.registry.install(extension);
    }

    if (changed) {
      await this.ctx.storage
        .put(EXEC_ALLOWED_KEY, allowed)
        .catch((error: unknown) => {
          // Losing this write costs continuity across an eviction, not the
          // prompt itself; the gate still applies to the run that is starting.
          logAgent('session.exec_gate_not_persisted', {
            reason: error instanceof Error ? error.message : String(error),
          });
        });
      // With the workspace installed, `exec` is one of its tools; flipping the
      // gate has to rebuild that set or the old capability outlives the check.
      if (this.computerAllowed) this.applyComputerTools(true);
    }
  }

  /**
   * Install or remove the workspace file tools for the prompt that is about to
   * run, mirroring `setExecAllowed`.
   *
   * `allowed` is the request path's gate (`agent_computer_enabled` +
   * `agent_computer_allowlist`). The binding is checked here, because only this
   * object knows whether the Worker that created it declared `WORKSPACE`: with
   * the flag on and no binding, the deployment is half-wired, so it logs once
   * and keeps today's tools instead of throwing on the first file call.
   *
   * Turning it on swaps `CodingTools` for a bash-only container extension and
   * installs the workspace extension (read/edit/write/delete/ls/find/grep, all
   * on the conversation's SQLite workspace). Turning it off does the reverse,
   * so an account that lost the gate is back on exactly the old tool set.
   */
  private async setComputerAllowed(allowed: boolean): Promise<void> {
    const bindingPresent = Boolean(this.workspaceTools);
    if (allowed && !bindingPresent && !this.computerBindingMissingLogged) {
      this.computerBindingMissingLogged = true;
      logAgent('computer.binding_missing', { userId: this.userId });
    }

    const effective = allowed && bindingPresent;
    const changed = this.computerAllowed !== effective;
    this.computerAllowed = effective;
    this.applyComputerTools(effective);

    if (changed) {
      await this.ctx.storage
        .put(COMPUTER_ALLOWED_KEY, effective)
        .catch((error: unknown) => {
          // Same trade as the exec gate: continuity across an eviction, not
          // this prompt.
          logAgent('session.computer_gate_not_persisted', {
            reason: error instanceof Error ? error.message : String(error),
          });
        });
    }
  }

  /** Point the registry at the tool set the effective gate selects. */
  private applyComputerTools(enabled: boolean): void {
    // The workspace tool set is rebuilt per gate state: `exec` is only offered
    // when this run is allowed to run it.
    this.workspaceTools?.setExecAllowed(this.execAllowed);
    if (enabled) {
      if (this.execExtension) {
        this.registry.uninstall(this.execExtension);
        this.execExtension = undefined;
      }
      if (!this.containerToolsInstalled) {
        // `coding-tools` also owns read/write/edit; those now come from the
        // workspace, so the whole extension goes and only `bash` comes back.
        this.registry.uninstall(CodingTools);
        this.registry.install(ContainerTools);
        this.containerToolsInstalled = true;
      }
      if (this.workspaceExtension) {
        this.registry.uninstall(this.workspaceExtension);
        this.workspaceExtension = undefined;
      }
      const extension = this.workspaceTools
        ? workspaceToolExtension({
            allowed: true,
            toolbox: this.workspaceTools,
          })
        : null;
      if (extension) {
        this.workspaceExtension = extension;
        this.registry.install(extension);
      }
      return;
    }

    if (this.workspaceExtension) {
      this.registry.uninstall(this.workspaceExtension);
      this.workspaceExtension = undefined;
    }
    if (this.containerToolsInstalled) {
      this.registry.uninstall(ContainerTools);
      this.registry.install(CodingTools);
      this.containerToolsInstalled = false;
    }
    // Back on the container tool set, `exec` comes from the legacy loader again
    // when the account is allowed it.
    if (this.execAllowed && !this.execExtension) {
      void this.setExecAllowed(true);
    }
  }

  /**
   * Close the workspace RPC clients cached by `WorkspaceToolbox`.
   *
   * The platform gives a Durable Object no eviction callback, so an evicted
   * object can only drop the map with its isolate; this is the hook the
   * teardown paths can call. Closing twice is harmless.
   */
  dispose(): void {
    this.workspaceTools?.dispose();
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
    // A subagent's conversation is real to pi but not one of the user's: it has
    // no title of its own to show, it is not resumable from the UI, and its
    // workspace is the parent's. `PiSessions.list()` includes it (pi records the
    // ownership edge), so the marker written at creation is what removes it.
    const subagents = await this.ctx.storage.list<string>({
      prefix: 'subagent:',
    });
    sessions = sessions.filter(
      (info) =>
        !archived.has(`deleted:${info.id}`) &&
        !subagents.has(`subagent:${info.id}`)
    );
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
   * The name a conversation is addressed by outside this object: its Sandbox
   * object and its R2 prefix. Derived from this object's own user, so a request
   * cannot choose which user's namespace it lands in.
   */
  private workspaceName(sessionId: string): string {
    return sandboxName(this.userId, sessionId);
  }

  /**
   * The ConversationWorkspace object that owns a conversation's files, when this
   * deployment binds one.
   *
   * The binding is checked, not the `computer` gate: an account that lost the
   * flag — or a deployment that turned it off — can still own workspace objects
   * from an earlier run, and a delete has to reach them or those files outlive
   * the account. A half-wired Worker has no binding and therefore nothing to
   * dispose.
   */
  private workspaceObjectFor(
    sessionId: string
  ): { dispose(): Promise<void> } | null {
    const binding = this.env.WORKSPACE;
    if (!binding) return null;
    return binding.getByName(
      workspaceName(this.userId, sessionId)
    ) as unknown as { dispose(): Promise<void> };
  }

  /**
   * The backup name (`<userId>:<conversation>`) a conversation's workspace is
   * stored under, resolving a subagent child to its parent.
   */
  private async backupNameFor(sessionId: string): Promise<string> {
    return this.workspaceName(await this.workspaceConversation(sessionId));
  }

  /** Whether a workspace was ever used under `name` (`workspace-used:`). */
  private async workspaceUsed(name: string): Promise<boolean> {
    return (
      (await this.ctx.storage.get<WorkspaceUsed>(workspaceUsedKey(name))) !==
      undefined
    );
  }

  /**
   * Erase a conversation's workspace object, or refuse to claim it is gone.
   *
   * The object id lives only in this instance's storage, so once a purge clears
   * that storage the SQLite body can never be addressed again — which is why the
   * outcomes are four, not a boolean:
   *
   * - `erased`: a bound object was disposed.
   * - `none`: there is nothing to erase — no binding and the conversation never
   *   used a workspace, or the object answered the one "fresh/empty" SQLite
   *   error. `isFreshWorkspaceError` is deliberately narrow: any other failure
   *   is an object that could not be reached, never "empty".
   * - `missing`: the conversation *did* use a workspace but this Worker has no
   *   `WORKSPACE` binding — the pair a rollback leaves behind. Reporting success
   *   here would destroy the only name addressing files that still exist.
   * - `failed`: the object could not be disposed. The name must survive to retry.
   */
  private async eraseWorkspace(
    sessionId: string
  ): Promise<'erased' | 'none' | 'missing' | 'failed'> {
    const name = this.workspaceName(sessionId);
    const workspace = this.workspaceObjectFor(sessionId);
    if (!workspace) {
      if (await this.workspaceUsed(name)) {
        logAgent('session.workspace_binding_missing', { sessionId, name });
        return 'missing';
      }
      return 'none';
    }
    try {
      await workspace.dispose();
      return 'erased';
    } catch (error) {
      if (isFreshWorkspaceError(error)) return 'none';
      logAgent('session.workspace_dispose_failed', {
        sessionId,
        reason: error instanceof Error ? error.message : String(error),
      });
      return 'failed';
    }
  }

  /**
   * Whether this conversation was created by the `subagent` tool.
   *
   * The marker is written before the child's first run, so it is also the answer
   * the depth check and the list filter read.
   */
  private async isSubagentConversation(
    conversationId: string
  ): Promise<boolean> {
    return (
      (await this.ctx.storage.get<string>(`subagent:${conversationId}`)) !==
      undefined
    );
  }

  /**
   * The conversation whose workspace `conversationId` works in.
   *
   * A top-level conversation owns its own; a child resolves to its parent, which
   * is the only id `sandboxName` is ever applied to for it.
   */
  private async workspaceConversation(conversationId: string): Promise<string> {
    const remembered = this.workspaceOwners.get(conversationId);
    if (remembered !== undefined) return remembered;
    const parent = await this.ctx.storage.get<string>(
      `subagent:${conversationId}`
    );
    const owner = parent ?? conversationId;
    this.workspaceOwners.set(conversationId, owner);
    return owner;
  }

  /**
   * Record a child conversation. Idempotent: a replayed tool call marks the same
   * child again.
   *
   * Two keys in one write: the child's parent (which the workspace routing and
   * the list filter read), and the parent's "has ever delegated" index. The
   * index is what lets settlement skip pi entirely for the conversations that
   * never used the tool — the common case — instead of opening a transaction to
   * scan for children there are none of. It is written before the child is
   * submitted, so no child that can spend tokens is unindexed.
   */
  private async adoptSubagent(
    childId: string,
    parentId: string
  ): Promise<void> {
    await (
      this.ctx.storage as unknown as {
        put(entries: Record<string, string | number>): Promise<void>;
      }
    ).put({
      [`subagent:${childId}`]: parentId,
      [`subagents:${parentId}`]: Date.now(),
    });
    this.workspaceOwners.set(childId, parentId);
  }

  /**
   * Refuse a conversation a subagent tool owns.
   *
   * A child is real to pi but not a conversation of the user's. Serving it would
   * expose a transcript the user never opened, and a delete would tear down a
   * workspace that belongs to the parent; `messages`, `watch` and `remove` are
   * the doors the API routes use, so the refusal lives here.
   */
  private async assertUserConversation(sessionId: string): Promise<void> {
    if (await this.isSubagentConversation(sessionId)) {
      throw new SubagentConversationError(sessionId);
    }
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
   *
   * Removal is three states, not a Boolean: `live → deleting → gone`.
   * `deleted:<id>` is the tombstone and exists in both non-live states;
   * `purge-pending:<id>` records a teardown still owed. Reads refuse both, so a
   * viewer cannot keep a stream on a tombstone, and a second `remove` can see
   * "being removed" instead of assuming "present".
   *
   * `false` means "busy": removing it would dispose the container under the running
   * task, so the caller is told to stop it first instead of silently killing work.
   * An archived conversation returns `true` without a second teardown; if the first
   * attempt left the teardown pending, this call finishes it.
   */
  async remove(sessionId: string): Promise<boolean> {
    // A child is not in the user's list, so a delete that reaches one is either a
    // stale tab or a hand-made request; both would dispose the *parent's*
    // workspace by its own name.
    await this.assertUserConversation(sessionId);
    // Serialized with `submit`: a restore must not interleave with the teardown
    // that deletes the very backup it is reading.
    return this.withConversation(sessionId, async () => {
      if (await this.isArchived(sessionId)) {
        // `deleting`: the first attempt failed after the conversation was hidden.
        // Finishing that teardown is idempotent; a `gone` conversation is untouched.
        if (await this.isPurgePending(sessionId)) {
          await this.purgeConversation(sessionId);
        }
        return true;
      }

      // The decision is a pure function so it can be tested without a Durable Object.
      if (
        removalRefusal(await this.harness.sessions.list(), sessionId) === 'busy'
      ) {
        return false;
      }

      // live → deleting. Tombstone and intent land in one atomic write: a crash
      // between hiding the conversation and recording the teardown used to leave
      // files in R2 that nothing would ever remove.
      await this.putPendingPurge(sessionId);
      await this.purgeConversation(sessionId);
      return true;
    });
  }

  /**
   * Whether `remove` has archived this conversation — `deleting` or `gone`.
   *
   * The marker is written first, so it is the authoritative answer even when the
   * backup or the container teardown failed.
   */
  private async isArchived(sessionId: string): Promise<boolean> {
    return (
      (await this.ctx.storage.get<number>(`deleted:${sessionId}`)) !== undefined
    );
  }

  /** Whether this archived conversation's teardown is still owed. */
  private async isPurgePending(sessionId: string): Promise<boolean> {
    return (
      (await this.ctx.storage.get<PurgePending>(
        `purge-pending:${sessionId}`
      )) !== undefined
    );
  }

  /**
   * Whether a whole-account purge is in flight for this conversation.
   *
   * `purge()` writes this tombstone before it touches any workspace, and the
   * per-conversation chain makes the two orders safe: a submit already inside
   * the chain finishes first (its files are erased after it), and one that
   * arrives later is refused by `assertLive` instead of recreating the files the
   * wipe is in the middle of deleting.
   */
  private async isPurging(sessionId: string): Promise<boolean> {
    return (
      (await this.ctx.storage.get<number>(`purging:${sessionId}`)) !== undefined
    );
  }

  /**
   * live → deleting, durably.
   *
   * The tombstone and the purge intent are one write, so an eviction (or a failed
   * step) can never leave a conversation hidden with nothing recording that its
   * files are still owed. A retry writes the same record again.
   */
  private async putPendingPurge(sessionId: string): Promise<void> {
    await (
      this.ctx.storage as unknown as {
        put(entries: Record<string, number | PurgePending>): Promise<void>;
      }
    ).put({
      [`deleted:${sessionId}`]: Date.now(),
      [`purge-pending:${sessionId}`]: { sessionId } satisfies PurgePending,
    });
  }

  /**
   * The teardown half of a removal: delete the R2 prefix, then stop the
   * container.
   *
   * Both steps are safe to repeat, which is what makes a startup retry possible.
   * The intent is cleared — `deleting → gone` — only when both succeeded. A
   * failure is logged by `performRemoval` and leaves the intent and the tombstone
   * in place for the next attempt; it never resurrects the conversation.
   */
  private async purgeConversation(sessionId: string): Promise<boolean> {
    const sandbox = this.sandboxFor(sessionId);
    let complete = true;

    // The workspace is a second Durable Object, and the only copy of the id that
    // names it is the one this object holds. Dispose it first: a refusal (no
    // binding but a workspace was used, or a dispose that failed) leaves the
    // purge intent and the tombstone on disk, so `onStart` retries before the
    // container or the R2 prefix is touched and while the name is still there to
    // retry from. Its `dispose()` also precedes the Sandbox's, whose own
    // `dispose()` clears that object's storage.
    const erased = await this.eraseWorkspace(sessionId);
    if (erased === 'missing' || erased === 'failed') {
      this.dispose();
      return false;
    }
    // Release this object's cached workspace clients; they point at the object
    // just closed, and every later call dials a fresh one.
    this.dispose();

    await performRemoval(
      sessionId,
      {
        markDeleted: () => this.putPendingPurge(sessionId),
        removeBackup: async () => {
          try {
            await sandbox.removeBackup(this.workspaceName(sessionId));
          } catch (error) {
            complete = false;
            throw error;
          }
        },
        dispose: async () => {
          try {
            await sandbox.dispose();
          } catch (error) {
            complete = false;
            throw error;
          }
        },
      },
      (event, data) => logAgent(event, data)
    );
    if (complete) {
      await this.ctx.storage.delete(`purge-pending:${sessionId}`);
    }
    return complete;
  }

  /**
   * Finish removals whose teardown stopped before both steps were done.
   *
   * `remove` writes the intent with the tombstone before it touches R2 or the
   * container, so a crash or a failed step leaves it on disk. Lifecycle calls
   * this under `blockConcurrencyWhile` on every activation; a failure is logged
   * and changes nothing, so the tombstone and the intent survive to the next
   * start. Clearing the intent is the `gone` transition.
   */
  async onStart(): Promise<void> {
    // Rebuild the tool set a recovered run was using before Lifecycle resumes
    // it. A failure here is a missing tool, not a broken start.
    await this.ctx.storage
      .get<boolean>(EXEC_ALLOWED_KEY)
      .then((allowed) => {
        if (allowed === true) return this.setExecAllowed(true);
      })
      .catch(() => {});
    // The workspace tools are conversation-routed, so one extension serves every
    // conversation this object resumes; only the gate has to be restored.
    await this.ctx.storage
      .get<boolean>(COMPUTER_ALLOWED_KEY)
      .then((allowed) => {
        if (allowed === true) return this.setComputerAllowed(true);
      })
      .catch(() => {});

    let pending: Map<string, PurgePending>;
    try {
      pending = await this.ctx.storage.list<PurgePending>({
        prefix: 'purge-pending:',
      });
    } catch (error) {
      logAgent('session.purge_retry_failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const key of pending.keys()) {
      const sessionId = key.slice('purge-pending:'.length);
      await this.withConversation(sessionId, () =>
        this.purgeConversation(sessionId)
      ).catch((error: unknown) => {
        logAgent('session.purge_retry_failed', {
          sessionId,
          reason: error instanceof Error ? error.message : String(error),
        });
      });
    }

    // A turn that settled (or died) before its workspace export left
    // `export-pending:<name>`; finish it now, while nothing can write. Purges
    // ran first so a conversation that is being erased is skipped by the
    // archived check rather than exported back into the prefix it just lost.
    let owed: Map<string, ExportPending>;
    try {
      owed = await this.ctx.storage.list<ExportPending>({
        prefix: 'export-pending:',
      });
    } catch (error) {
      logAgent('session.workspace_export_failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const [key, marker] of owed) {
      await this.withConversation(marker.sessionId, () =>
        this.drainExportPending(marker.sessionId)
      ).catch((error: unknown) => {
        logAgent('session.workspace_export_failed', {
          sessionId: marker.sessionId,
          key,
          reason: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  /**
   * Refuse to serve a conversation that is being removed, purged or already gone.
   *
   * All three states carry a tombstone (`deleted:`, `purging:`); `purge-pending:`
   * only says whether a teardown is still owed. Serving any of them is the bug: a
   * viewer would hold a stream on a tombstone, and a read would answer from data
   * a purge is deleting.
   */
  private async assertLive(sessionId: string): Promise<void> {
    if (
      (await this.isArchived(sessionId)) ||
      (await this.isPurging(sessionId))
    ) {
      throw new ArchivedConversationError(sessionId);
    }
  }

  /**
   * Run one conversation's mutating work in order.
   *
   * A Durable Object serves one request at a time but yields at every `await`,
   * so `remove` could otherwise mark a conversation deleted between `submit`'s
   * archived check and its restore. The map holds one tail per conversation; a
   * later call waits for it, and a failed call does not poison the chain.
   */
  private withConversation<T>(
    sessionId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const previous = this.conversationChains.get(sessionId);
    const run = previous ? previous.then(fn) : fn();
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.conversationChains.set(sessionId, tail);
    void tail.then(() => {
      if (this.conversationChains.get(sessionId) === tail) {
        this.conversationChains.delete(sessionId);
      }
    });
    return run;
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

    const subagents = await this.ctx.storage.list<string>({
      prefix: 'subagent:',
    });
    // Every workspace this account ever used must be erased before the names are
    // lost, not only the conversations pi still lists: `workspace-used:` is the
    // only record of a workspace whose transcript is already archived. The union
    // is what makes `deleteAll()` below safe.
    const used = await this.ctx.storage.list<WorkspaceUsed>({
      prefix: 'workspace-used:',
    });
    const targets = new Set<string>();
    for (const info of sessions) {
      if (subagents.has(`subagent:${info.id}`)) continue;
      targets.add(info.id);
    }
    for (const marker of used.values()) {
      // A subagent's conversation has no workspace of its own: its container and
      // R2 prefix are the parent's, and the parent's own turn below removes them.
      // Disposing the child's name would address a container that never existed.
      if (subagents.has(`subagent:${marker.sessionId}`)) continue;
      targets.add(marker.sessionId);
    }

    // Fence the wipe before any object is touched: a prompt that arrives after
    // this point must not restore a workspace the wipe is about to erase, and one
    // already inside the conversation's chain settles first (the erase below
    // takes that same chain). The tombstones go with `deleteAll()`; surviving a
    // failure is the point — the account is still there, and nothing may recreate
    // the files meanwhile.
    if (targets.size > 0) {
      await (
        this.ctx.storage as unknown as {
          put(entries: Record<string, number>): Promise<void>;
        }
      ).put(
        Object.fromEntries(
          [...targets].map((sessionId) => [`purging:${sessionId}`, Date.now()])
        )
      );
    }

    for (const sessionId of targets) {
      // The workspace is its own object and the ids naming it live only in this
      // object's storage. Erase it first and abort the wipe on any refusal:
      // after `deleteAll()` no name survives to retry from, and a deleted
      // account with its files still in a workspace is worse than a deletion the
      // caller retries. The conversation's chain is held for the whole teardown,
      // so a submit cannot create files between the erase and the container's.
      const erased = await this.withConversation(sessionId, async () => {
        const outcome = await this.eraseWorkspace(sessionId);
        if (outcome === 'missing' || outcome === 'failed') return false;
        // Before the wipe: after it the ids are unrecoverable.
        await this.sandboxFor(sessionId)
          .removeBackup(this.workspaceName(sessionId))
          .catch((error: unknown) => {
            logAgent('session.backup_remove_failed', {
              sessionId,
              reason: error instanceof Error ? error.message : String(error),
            });
          });
        await this.sandboxFor(sessionId)
          .dispose()
          .catch((error: unknown) => {
            logAgent('session.sandbox_dispose_failed', {
              sessionId,
              reason: error instanceof Error ? error.message : String(error),
            });
          });
        return true;
      });
      if (!erased) {
        this.dispose();
        return false;
      }
    }

    // The cached clients name workspaces this account no longer owns; release
    // them before the storage that holds the names is gone.
    this.dispose();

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
    // the live count is what the cap can act on. Only conversations the user can
    // see count: a subagent child is created by a tool, not by the user, and
    // charging it against this cap would let delegation consume the allowance.
    const [archivedBefore, subagents] = await Promise.all([
      this.ctx.storage.list<number>({ prefix: 'deleted:' }),
      this.ctx.storage.list<string>({ prefix: 'subagent:' }),
    ]);
    const live = (await this.harness.sessions.list()).filter(
      (info) =>
        !archivedBefore.has(`deleted:${info.id}`) &&
        !subagents.has(`subagent:${info.id}`)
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
    return this.withConversation(fromId, async () => {
      // A fork copies the source transcript into a top-level conversation; doing
      // that to a subagent's conversation would surface it under a new id.
      await this.assertUserConversation(fromId);
      const session = await this.harness.sessions.fork(fromId);
      // A fork starts with the parent's entries, so its token total starts at the
      // parent's. Seeding the watermark at that total is what keeps the first
      // settlement from billing history the parent already paid for — and, with no
      // `settled:` at all, from billing the entire copied transcript. The parent's
      // own unsettled delta stays the parent's to settle.
      await this.ctx.storage.put(
        `settled:${session.id}`,
        await this.inheritedTokens(session.id, fromId)
      );
      return { id: session.id };
    });
  }

  /**
   * The baseline a fresh fork starts from: the tokens it inherited.
   *
   * The fork's own transcript is authoritative. If it cannot be read, the parent's
   * settled watermark is the fallback: it can under-seed (the parent's last run is
   * then billed inside the fork) but it can never bill the whole copied history.
   */
  private async inheritedTokens(
    sessionId: string,
    parentId: string
  ): Promise<number> {
    try {
      const records = await this.harness.messages({ session: sessionId });
      return usageOfEntries(records.map(toTranscriptEntry)).totalTokens;
    } catch (error) {
      logAgent('session.fork_baseline_failed', {
        sessionId,
        parentId,
        reason: error instanceof Error ? error.message : String(error),
      });
      return (await this.ctx.storage.get<number>(`settled:${parentId}`)) ?? 0;
    }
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
    kind: QuotaKind,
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
    reserved?: number;
    /** The prompt was free by configuration; settlement must never charge it. */
    freeRun?: boolean;
    /**
     * The request path's `agent_exec_enabled` + allowlist decision for this
     * user. Absent (an older Worker during a rolling deploy) means off.
     */
    exec?: boolean;
    /**
     * The request path's `agent_computer_enabled` + allowlist decision. Absent
     * means off, so an older Worker keeps today's container tools.
     */
    computer?: boolean;
  }): Promise<{ accepted: boolean; operationId: string }> {
    return this.withConversation(input.sessionId, async () => {
      // A child's id is not a conversation the user may address: submitting to it
      // would restore a workspace named after the child (which has no container)
      // and start a run outside the tool that owns it.
      await this.assertUserConversation(input.sessionId);
      // `remove` archives a conversation; a prompt that arrives afterwards must
      // not restore its workspace or start a run against deleted data. The read
      // happens inside the chain, so `remove` cannot mark it in between this
      // check and the restore below. This also guards the workspace quota check
      // further down: it never runs for a conversation that is being removed.
      await this.assertLive(input.sessionId);

      // Before the run exists: pi snapshots the registry when it admits the
      // submission, so the tool has to be in place now or not at all. It is
      // resolved here rather than after the quota check because the first-run
      // import below is gated on the same effective flag (flag + binding).
      await this.setComputerAllowed(input.computer === true);

      // A flagged turn is about to write the conversation's SQLite workspace,
      // and a turn that settled (or died) earlier may still owe its R2 copy.
      // Both facts are durable before the run can change a file: the used
      // marker outlives the flag (a purge refuses over it) and the pending
      // marker is what recovery and the next submit find.
      if (this.env.WORKSPACE) {
        await this.beginWorkspaceTurn(input.sessionId);
      }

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
      // Re-read after the restore: the answer that matters is the one on disk
      // now, not the one this call saw before doing I/O.
      await this.assertLive(input.sessionId);

      // The SQLite workspace of a conversation flagged for the first time is
      // empty, while R2 already holds the container's backup. Put that backup
      // where the file tools look before the run can read nothing. Behind the
      // effective gate, so an unflagged conversation never dials the workspace
      // and never reads the manifest; `imported:<name>` makes every later run a
      // no-op once the backup has been migrated (a conversation with no backup
      // stays checkable, so a backup that appears later is still imported).
      if (this.computerAllowed) {
        await this.importWorkspaceFromBackup(input.sessionId).catch(
          (error: unknown) => {
            logAgent('session.workspace_import_failed', {
              sessionId: input.sessionId,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        );
        // A `remove` that landed while the import was reading R2 wins; the run
        // must not start on files the tombstone owns.
        await this.assertLive(input.sessionId);
      }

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

      // Before the run exists: pi snapshots the registry when it admits the
      // submission, so the tool has to be in place now or not at all.
      await this.setExecAllowed(input.exec === true);
      // Both gates are known only now (`computer` was applied earlier in this
      // method), and `exec` belongs to the workspace tool set when the workspace
      // owns it. Rebuilding here makes the registration order irrelevant.
      if (this.computerAllowed) this.applyComputerTools(true);

      // The baseline is taken before pi admits the prompt, so it covers exactly
      // the transcript that exists before this run. It must stay after
      // `setExecAllowed`: the seed can be the call that opens pi, and the tool set
      // has to be installed before anything opens the harness. In the same
      // critical section as `harness.submit`, `fork`, `reset` and the
      // settlement, so nothing can advance the transcript between read and write.
      await this.seedSettledBaseline(input.sessionId);

      const receipt = await this.harness.submit(input.text, {
        session: input.sessionId,
        operationId: input.operationId,
        whenBusy: input.whenBusy,
      });
      const reserved = Math.max(0, input.reserved ?? 0);
      const freeRun = input.freeRun === true;
      // Durable *before* the settlement is left to `waitUntil`: an eviction between
      // `run_end` and the intent write used to take the charge with the isolate.
      // `settleIfOwed` deletes this once the intent exists; startup recovery prices
      // whatever marker is left without one.
      await this.ctx.storage.put(`settle-pending:${receipt.operationId}`, {
        sessionId: input.sessionId,
        reserved,
        freeRun,
      } satisfies SettlePending);
      // Settle when *this run* ends, not when a spectator happens to be watching:
      // the earlier hook lived in `watch()`, so a prompt submitted through the API
      // (or with the tab closed) was never charged.
      (
        this.ctx as unknown as { waitUntil(p: Promise<unknown>): void }
      ).waitUntil(
        this.settleWhenDone(input.sessionId, receipt.operationId, reserved, {
          freeRun,
        })
      );
      return { accepted: receipt.accepted, operationId: receipt.operationId };
    });
  }

  async steer(input: {
    sessionId: string;
    text: string;
    operationId: string;
  }): Promise<{ accepted: boolean }> {
    await this.assertUserConversation(input.sessionId);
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
    await this.assertUserConversation(input.sessionId);
    // C owns cancellation: the execution env passes the run's abort signal to the
    // command it started, so stopping the run kills exactly that process. Killing
    // every command here would also kill a sibling run's work.
    return this.harness.abort({
      session: input.sessionId,
      operationId: input.operationId,
    });
  }

  async messages(sessionId: string): Promise<TranscriptEntry[]> {
    // A removed conversation must answer the domain error, not a transcript: a
    // read that races `remove` would otherwise resurrect data mid-purge.
    await this.assertLive(sessionId);
    // A subagent's conversation answers like an unknown id. This is also the
    // ownership probe the files route asks before it opens a container.
    await this.assertUserConversation(sessionId);
    const entries = await this.harness.messages({ session: sessionId });
    return entries.map(toTranscriptEntry);
  }

  async pending(sessionId: string): Promise<{ operationId: string }[]> {
    await this.assertLive(sessionId);
    await this.assertUserConversation(sessionId);
    const pending = await this.harness.pending({ session: sessionId });
    return pending.map((item) => ({ operationId: item.operationId }));
  }

  async reset(sessionId: string, handoff?: string): Promise<void> {
    // Serialized with settlement: the transcript is about to shrink, and a
    // settlement that read the old total while this ran would either price the
    // wrong range or leave a watermark above every future total.
    return this.withConversation(sessionId, async () => {
      await this.harness.session(sessionId).reset(handoff);
      // Rebase the watermark on what the transcript holds now. The old total
      // describes history that no longer exists, and keeping it made every run
      // until the conversation caught back up free. Children are unaffected by a
      // reset and their spend is already in the watermark, so the rebase is the
      // *subtree* total: a parent-only total would bill them a second time.
      const records = await this.harness.messages({ session: sessionId });
      await this.ctx.storage.put(
        `settled:${sessionId}`,
        await this.subtreeTotalTokens(sessionId, records)
      );
    });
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
   *
   * `recovering` is the startup path: the operation is no longer pending, the
   * isolate that ran it is gone, and `Lifecycle.onStart` holds
   * `blockConcurrencyWhile`, so there is nothing to wait for, no immediate POST,
   * and no container left to back up. The intent it writes is picked up by the
   * drainer's own startup pass.
   *
   * `freeRun` is the prompt's own price decision, not a config read at settle
   * time: a free prompt's intent keeps the flag so a late or replayed
   * settlement agrees with the charge (nothing) at any token count.
   */
  private async settleWhenDone(
    sessionId: string,
    operationId: string,
    reserved: number,
    options: { recovering?: boolean; freeRun?: boolean } = {}
  ): Promise<void> {
    if (!options.recovering) {
      try {
        await this.harness.session(sessionId).wait(operationId);
      } catch {
        // A failed run still spent tokens; settle on what the transcript shows.
      }
    }

    // The read of `settled:` and the write that advances it are one critical
    // section: two concurrent readers must not both price the same range.
    await this.withConversation(sessionId, () =>
      this.settleIfOwed(sessionId, operationId, reserved, options)
    );

    if (options.recovering) return;

    // The run is over and the conversation is quiet: this is the cheapest moment to copy
    // the workspace out, and the only one where the files cannot change mid-walk.
    // A conversation `remove` archived has no workspace to keep.
    const sandbox = this.sandboxFor(sessionId);
    if (await this.isArchived(sessionId)) return;
    try {
      const bytes = await sandbox
        .workspaceBytes(this.workspaceName(sessionId))
        .catch(() => null);
      if (bytes !== null) {
        await this.ctx.storage.put(`workspace-bytes:${sessionId}`, bytes);
        logAgent('session.workspace_size', { sessionId, bytes });
      }
      if (await this.isArchived(sessionId)) return;
      await sandbox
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

      // The second pass: `syncUp` owns the container's copy and its manifest,
      // and this appends the files that only the SQLite workspace has. It runs
      // after `syncUp` (the container already wrote its side), never overwrites
      // a path the container lists, and never fails the settlement — a backup
      // that could not add a path is a missing rollback copy, not a failed run.
      //
      // Gated on the binding and on the conversation having *ever* used the
      // workspace, not on the live flag: turning the flag off must not strand
      // the files a flagged turn already wrote. It runs inside the
      // conversation's chain so the manifest read and write are one critical
      // section — a submit's import (CAN-WAIT race) or another settle cannot
      // read the old entry list and have its union overwritten.
      if (this.env.WORKSPACE && !(await this.isArchived(sessionId))) {
        await this.withConversation(sessionId, () =>
          this.exportAfterSettle(sessionId)
        ).catch((error: unknown) => {
          logAgent('session.workspace_export_failed', {
            sessionId,
            reason: error instanceof Error ? error.message : String(error),
          });
        });
      }
    } finally {
      // A `remove` that landed while the copy was in flight deleted the prefix and
      // `syncUp` wrote it again; honour the deletion instead of leaving a removed
      // conversation's files in R2. The re-check is in `finally` because a throw
      // from the walk, the byte count, or `syncUp` itself used to skip it.
      if (await this.isArchived(sessionId)) {
        await sandbox
          .removeBackup(this.workspaceName(sessionId))
          .catch((error: unknown) => {
            logAgent('session.backup_remove_failed', {
              sessionId,
              reason: error instanceof Error ? error.message : String(error),
            });
          });
      }
    }
  }

  /**
   * Record that a turn may write the workspace, and finish an older export
   * first.
   *
   * `workspace-used:` is written only by a turn that actually had the file
   * tools, and it outlives both the flag and the binding — `purge`/`remove`
   * read it to refuse erasing a workspace they cannot reach. `export-pending:`
   * is written by the same turn, before the run can write a file, so a turn
   * that settles (or dies) before its export leaves recovery something to find
   * instead of a stranded SQLite body.
   *
   * A pending marker from an earlier turn is drained here, inside this submit's
   * critical section and before the run changes the files it was meant to copy.
   * Runs inside `withConversation`.
   */
  private async beginWorkspaceTurn(sessionId: string): Promise<void> {
    const name = await this.backupNameFor(sessionId);
    const pendingKey = exportPendingKey(name);
    if ((await this.ctx.storage.get<ExportPending>(pendingKey)) !== undefined) {
      await this.drainExportPending(sessionId);
    }
    if (!this.computerAllowed) return;
    const now = Date.now();
    await (
      this.ctx.storage as unknown as {
        put(
          entries: Record<string, WorkspaceUsed | ExportPending>
        ): Promise<void>;
      }
    ).put({
      [workspaceUsedKey(name)]: { sessionId, at: now } satisfies WorkspaceUsed,
      [pendingKey]: { sessionId, at: now } satisfies ExportPending,
    });
  }

  /**
   * Mark the R2 copy owed at settle time, then attempt it.
   *
   * Written before the attempt, so an eviction between the write and the pass
   * is exactly the "settled but crashed before export" case recovery retries.
   * Runs inside `withConversation`.
   */
  private async exportAfterSettle(sessionId: string): Promise<void> {
    const name = await this.backupNameFor(sessionId);
    const pendingKey = exportPendingKey(name);
    if ((await this.ctx.storage.get<ExportPending>(pendingKey)) === undefined) {
      if (!(await this.workspaceUsed(name))) return;
      await this.ctx.storage.put(pendingKey, {
        sessionId,
        at: Date.now(),
      } satisfies ExportPending);
    }
    await this.drainExportPending(sessionId);
  }

  /**
   * Run the workspace export a pending marker says is owed.
   *
   * The marker is deleted only by `exportWorkspace`'s clean pass (`skipped ===
   * 0`), which is what stamps `exported:<name>`; a partial or failed pass, or a
   * Worker that no longer binds `WORKSPACE`, keeps it so the next submit or
   * `onStart` retries. Claiming success over surviving files is the failure this
   * exists to prevent.
   *
   * Assumes the caller holds the conversation's chain (`withConversation`), and
   * never throws: an export is a rollback copy, not the run.
   */
  private async drainExportPending(sessionId: string): Promise<void> {
    const name = await this.backupNameFor(sessionId);
    const pendingKey = exportPendingKey(name);
    if ((await this.ctx.storage.get<ExportPending>(pendingKey)) === undefined) {
      return;
    }
    if (await this.isArchived(sessionId)) {
      // A purge owns these files; exporting would recreate the prefix it is
      // deleting. There is no rollback copy to keep for a removed conversation.
      await this.ctx.storage.delete(pendingKey);
      return;
    }
    if (!this.env.WORKSPACE) {
      logAgent('session.workspace_export_binding_missing', { sessionId, name });
      return;
    }
    let result: ExportResult | null;
    try {
      result = await this.exportWorkspaceToBackup(sessionId);
    } catch (error) {
      logAgent('session.workspace_export_failed', {
        sessionId,
        reason: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (!result) {
      logAgent('session.workspace_export_binding_missing', { sessionId, name });
      return;
    }
    if (result.reason === 'exported' || result.reason === 'nothing-to-add') {
      await this.ctx.storage.delete(pendingKey);
      return;
    }
    logAgent('session.workspace_export_incomplete', {
      sessionId,
      reason: result.reason,
      files: result.files,
      skipped: result.skipped.length,
    });
  }

  /**
   * Add the files that live only in the conversation's SQLite workspace to the
   * backup `syncUp` just wrote.
   *
   * The client is dialled here rather than taken from `WorkspaceToolbox`: the
   * toolbox caches one per conversation for tool calls, and borrowing its map
   * would couple a settlement-time pass to the tool lifecycle. The client is
   * disposed in `finally`, so this is one stub per settled run, not a leak.
   *
   * `exportWorkspace` never overwrites a container path and never shrinks the
   * manifest; this method only chooses which conversation's workspace to read,
   * logs the outcome (if the caller does not), and reports it so the caller can
   * tell a clean pass from a partial one. `null` means this Worker binds no
   * workspace at all.
   */
  private async exportWorkspaceToBackup(
    sessionId: string
  ): Promise<ExportResult | null> {
    const binding = this.env.WORKSPACE;
    if (!binding) return null;
    const owner = await this.workspaceConversation(sessionId);
    const client = getWorkspace(
      binding.getByName(
        workspaceName(this.userId, owner)
      ) as unknown as WorkspaceSource
    );
    try {
      const result = await writeWorkspaceExport({
        // `syncUp` names the backup after the Sandbox object, so the export has
        // to use the same name or it would write a second prefix.
        name: this.workspaceName(owner),
        bucket: this.env.BACKUPS,
        fs: {
          readdir: (path) => client.fs.readdir(path),
          readFile: (path) => client.fs.readFile(path),
        },
        storage: this.ctx.storage,
      });
      if (result.files > 0) {
        logAgent('session.workspace_exported', {
          sessionId,
          files: result.files,
          bytes: result.bytes,
        });
      }
      return result;
    } finally {
      client[Symbol.dispose]();
    }
  }

  /**
   * Copy the conversation's R2 backup into its SQLite workspace, once.
   *
   * `syncDown` restores the container's copy; this is the other half, run next
   * to it and only for a conversation whose effective `computer` gate is on. A
   * flagged conversation that has never run the file tools has an empty
   * workspace object and a backup full of real work, so without this its first
   * prompt would see nothing. `importWorkspace` owns the once-only behaviour
   * through `imported:<name>` and resumes a partial pass from `restore:<name>`.
   *
   * The markers live in **this object's storage** (`this.ctx.storage`), not the
   * workspace object's: the Sandbox/workspace DO storage is not reachable over
   * RPC (the workspace exposes a filesystem stub, not a key/value handle), and
   * the session object already owns the per-conversation durability the submit
   * path runs inside (`withConversation`). Keying them by the backup name keeps
   * them a property of one conversation's migration.
   *
   * The client is dialled here rather than borrowed from `WorkspaceToolbox`, for
   * the same reason as the export: the toolbox's cache belongs to the tool-call
   * lifecycle. It is disposed in `finally`, so this is at most one stub per
   * submitted prompt.
   */
  private async importWorkspaceFromBackup(sessionId: string): Promise<void> {
    const binding = this.env.WORKSPACE;
    if (!binding) return;
    const owner = await this.workspaceConversation(sessionId);
    const name = this.workspaceName(owner);
    // Check the marker before dialling: a conversation that has already been
    // imported must cost neither a workspace RPC nor an R2 read.
    if ((await this.ctx.storage.get<number>(importedKey(name))) !== undefined) {
      return;
    }
    const client = getWorkspace(
      binding.getByName(
        workspaceName(this.userId, owner)
      ) as unknown as WorkspaceSource
    );
    try {
      const result = await importWorkspace({
        // `syncDown` names the backup after the Sandbox object, so the import has
        // to read the same prefix.
        name,
        bucket: this.env.BACKUPS,
        fs: {
          mkdir: (path, options) => client.fs.mkdir(path, options),
          writeFile: (path, content) => client.fs.writeFile(path, content),
        },
        storage: this.ctx.storage,
      });
      if (result.files > 0) {
        logAgent('session.workspace_imported', {
          sessionId,
          files: result.files,
          bytes: result.bytes,
          skipped: result.skipped.length,
        });
      }
    } finally {
      client[Symbol.dispose]();
    }
  }

  /**
   * Give a conversation a settlement baseline before its first run.
   *
   * `settleIfOwed` prices `total - settled`, so a conversation with no
   * `settled:` key has no baseline and its next run would bill the entire
   * transcript. `fork` and `reset` already write one; creation did not, so a
   * conversation that predates the key (or was created by an older build) had
   * none. This closes that gap where the run starts.
   *
   * The key is written even when the total is zero: its *presence* is what says
   * "the baseline is known". A fresh conversation that skipped the write would
   * look exactly like one that has never settled, which is the bug.
   *
   * The baseline is the *subtree* total, not the parent's own: a child's spend is
   * never submitted through `AgentSession.submit`, so it is priced by the parent's
   * settlement — seeding parent-only history would bill the child's tokens again.
   *
   * Runs inside `withConversation`, so the transcript read and the watermark write
   * cannot interleave with another submit, a fork, a reset or a settlement.
   */
  private async seedSettledBaseline(sessionId: string): Promise<void> {
    const watermarkKey = `settled:${sessionId}`;
    const known = await this.ctx.storage.get<number>(watermarkKey);
    if (known !== undefined) return;
    const total = await this.subtreeTotalTokens(
      sessionId,
      await this.harness.messages({ session: sessionId })
    );
    await this.ctx.storage.put(watermarkKey, total);
    if (total > 0) {
      logAgent('session.settled_baseline_seeded', { sessionId, total });
    }
  }

  /**
   * Price one finished operation against the conversation's watermark.
   *
   * Runs inside `withConversation`, so the read of `settled:` and the write that
   * advances it cannot interleave with a second settlement, a fork, or a reset.
   *
   * `settled:` is seeded at submit (first run), at fork and rebased at reset, so
   * `total - settled` only covers this run's own turns. A *negative* delta means
   * the transcript shrank under the watermark anyway (a reset or fork that landed
   * before its rebase); it is not a credit, so rebase to the total and charge
   * nothing.
   *
   * `total` is the subtree's: the conversation's assistant entries plus the
   * `pi.usage` ledger of every conversation its tasks created. A subagent child
   * is never submitted through `AgentSession.submit`, so it has no settlement of
   * its own — if the parent did not cover it here, its tokens would be spent and
   * never billed.
   */
  private async settleIfOwed(
    sessionId: string,
    operationId: string,
    reserved: number,
    options: { recovering?: boolean; freeRun?: boolean }
  ): Promise<void> {
    const records = await this.harness.messages({ session: sessionId });
    const total = await this.subtreeTotalTokens(sessionId, records);
    const watermarkKey = `settled:${sessionId}`;
    const pendingKey = `settle-pending:${operationId}`;
    const settled = (await this.ctx.storage.get<number>(watermarkKey)) ?? 0;
    const delta = total - settled;

    if (delta <= 0) {
      // Nothing to charge. A decreased total is rebased so the next run starts
      // from what is actually there; the marker goes because there is no intent
      // for startup recovery to look for.
      if (delta < 0) await this.ctx.storage.put(watermarkKey, total);
      await this.ctx.storage.delete(pendingKey);
      return;
    }

    const intent: SettleIntent = {
      userId: this.userId,
      sessionId,
      operationId,
      tokens: delta,
      watermark: total,
      reserved: Math.max(0, reserved),
      freeRun: options.freeRun === true,
    };
    // One write: the intent and the watermark advance together, so a crash
    // leaves the charge pending — never missing, and never scheduled twice.
    // The watermark is the conversation's total, so a replay finds a zero
    // delta even after the intent is delivered. The runtime's multi-key
    // `put` is atomic; the local runtime shim only declares the single-key
    // overload (like `deleteAll`/`waitUntil` above).
    await (
      this.ctx.storage as unknown as {
        put(entries: Record<string, SettleIntent | number>): Promise<void>;
      }
    ).put({
      [`settle-intent:${operationId}`]: intent,
      [watermarkKey]: total,
    });
    // The intent is durable, so the marker has done its job. Deleting it before
    // delivery is right: the drainer owns the intent from here, and startup
    // recovery must not re-price a range that already has an intent.
    await this.ctx.storage.delete(pendingKey);
    if (options.recovering) return;
    // The drainer owns retries on the alarm; the immediate flush only makes
    // the common case (the Worker is up) settle without waiting for one.
    await this.settleDrainer.enqueue(operationId);
    await this.flushSettleIntent(operationId);
  }

  /**
   * Tokens the conversation and the children its tasks created have spent.
   *
   * The parent's own number comes from its transcript (each assistant entry
   * carries the usage of the response that produced it). A child's comes from
   * its `pi.usage` ledger: a child run is admitted by the subagent tool through a
   * conversation handle, not through `AgentSession.submit`, so no settlement of
   * its own ever prices it.
   *
   * Runs inside `withConversation`, so the read is serialized with the parent's
   * settlement, `reset` and `fork` — the same critical section that advances the
   * watermark. The scan is paged and capped: a cursor that keeps answering must
   * not spin a settlement forever.
   */
  private async subtreeTotalTokens(
    sessionId: string,
    records: readonly { kind: string; model?: unknown; data?: unknown }[]
  ): Promise<number> {
    const own = usageOfEntries(records.map(toTranscriptEntry)).totalTokens;

    // The common case: this conversation never delegated, so there is nothing
    // to page and no reason to open pi's transaction at all. The index is
    // written with the child's marker, before the child can run.
    if (
      (await this.ctx.storage.get<number>(`subagents:${sessionId}`)) ===
      undefined
    ) {
      return own;
    }

    // `pi()` opens the harness if this call is the first to need it, which is
    // also what captures the background context. Skipping the read when the
    // context was absent would silently leave a child's spend unbilled, so an
    // absent context after an open is a fault, not a zero.
    const pi = await this.harness.pi();
    const context = this.harnessContext;
    if (!context) throw new Error('pi opened without a background context');

    const childTokens = await pi.commit(async (tx) => {
      const totals: number[] = [];
      let cursor: Cursor | undefined;
      for (let page = 0; page < SUBAGENT_SCAN_MAX_PAGES; page += 1) {
        const result = await tx.scanConversations(
          {
            ownerConversationId: Number(sessionId) as PiConversationId,
          },
          SUBAGENT_SCAN_PAGE_SIZE,
          cursor
        );
        for (const child of result.items) {
          totals.push(usageTokensOf(await tx.doc(UsageDoc, child.id)));
        }
        if (!result.next) return totals;
        cursor = result.next;
      }
      // The cap was reached: the pages read are still billed, and the log says
      // the rest are not, rather than letting a cursor loop hide the spend.
      logAgent('session.subagent_scan_capped', {
        sessionId,
        pages: SUBAGENT_SCAN_MAX_PAGES,
        children: totals.length,
      });
      return totals;
    }, context);

    return subtreeTokens(own, childTokens);
  }

  /**
   * Startup repair for the gap between `run_end` and the intent write.
   *
   * `submit` records `settle-pending:<operationId>` before the run's settlement
   * is left to `waitUntil`, so an eviction in that gap leaves a marker with no
   * intent — the charge used to vanish with the isolate. This prices any such
   * operation from the transcript, exactly as the lost `settleWhenDone` would
   * have, and leaves the intent for the drainer's own startup pass to post.
   *
   * It runs inside `Lifecycle.onStart`, which holds `blockConcurrencyWhile` and
   * resets the object after 30 seconds: it touches only local storage and pi's
   * SQLite, never the settle endpoint or the sandbox.
   */
  private async reconcileSettlePending(): Promise<void> {
    const prefix = 'settle-pending:';
    const markers = await this.ctx.storage.list<SettlePending>({ prefix });
    for (const [key, marker] of markers) {
      const operationId = key.slice(prefix.length);
      if (
        await this.ctx.storage.get<SettleIntent>(`settle-intent:${operationId}`)
      ) {
        // The intent is durable and the drainer owns it; the marker is its shadow.
        await this.ctx.storage.delete(key);
        continue;
      }
      // pi resumed this operation after the eviction: it is still running, so
      // settle it when it ends. The marker survives; the next startup retries if
      // this run dies too.
      const pending = await this.harness
        .pending({ session: marker.sessionId })
        .catch(() => []);
      if (pending.some((item) => item.operationId === operationId)) continue;
      await this.settleWhenDone(
        marker.sessionId,
        operationId,
        marker.reserved,
        {
          recovering: true,
          // A marker written before `freeRun` existed has no flag; absent means
          // paid, which is the safe direction.
          freeRun: marker.freeRun === true,
        }
      );
    }
  }

  /**
   * Post one stored intent. Only `ok: true` deletes it: a failure that may
   * succeed on a retry stays for the drainer, and a refusal is left for the
   * drainer to log and surrender (it owns that policy). An intent that is
   * already gone counts as delivered — there is nothing left to do.
   */
  private async flushSettleIntent(operationId: string): Promise<SettleResult> {
    const key = `settle-intent:${operationId}`;
    const intent = await this.ctx.storage.get<SettleIntent>(key);
    if (!intent) return { ok: true };
    const result = await this.settlePort.post(intent);
    if (result.ok) await this.ctx.storage.delete(key);
    return result;
  }

  /** Delete a surrendered intent: it is never going to be charged. */
  private async dropSettleIntent(operationId: string): Promise<void> {
    await this.ctx.storage.delete(`settle-intent:${operationId}`);
  }

  /** Ids of intents still on disk, for the drainer's startup recovery. */
  private async listSettleIntents(): Promise<string[]> {
    const prefix = 'settle-intent:';
    const intents = await this.ctx.storage.list<SettleIntent>({ prefix });
    return [...intents.keys()].map((key) => key.slice(prefix.length));
  }

  async watch(sessionId: string): Promise<ReadableStream<Uint8Array>> {
    // Refuse at the door: a viewer reconnecting after `remove` must not get a
    // snapshot of the tombstone, and a teardown must not race a new listener.
    await this.assertLive(sessionId);
    // The events route has no ownership check of its own; this is the one door
    // that keeps a subagent's stream unreachable.
    await this.assertUserConversation(sessionId);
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
        // The projection lives in the Entities layer, so the snapshot the
        // client rebuilds from and the one the reducer understands cannot drift.
        push(toSnapshotFrame(snap));

        void events.start(async (batch) => {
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
 * Tokens in one conversation's `pi.usage` ledger.
 *
 * pi keeps that document as a bucket per model and per tool, each a pi-ai
 * `Usage` (with its cost split). Settlement needs the count only, and every
 * bucket's `totalTokens` already includes its input/output split, so the sum of
 * the buckets is the conversation's whole spend — compaction summarization
 * attempts included, which have no transcript entry to count.
 */
function usageTokensOf(state: {
  readonly models: Readonly<Record<string, { readonly totalTokens: number }>>;
  readonly tools: Readonly<Record<string, { readonly totalTokens: number }>>;
}): number {
  let total = 0;
  for (const bucket of [state.models, state.tools]) {
    for (const usage of Object.values(bucket)) total += usage.totalTokens;
  }
  return total;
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

/**
 * A prompt addressed to a conversation the user removed.
 *
 * Removal archives rather than deletes, so the id still exists in pi's tables;
 * accepting the prompt would restore its workspace and write into a
 * conversation the user took off their list. The caller can map this to 410
 * instead of retrying: the marker is never cleared.
 */
