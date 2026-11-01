/**
 * ConversationWorkspace Durable Object — the SQLite-backed file store for one
 * conversation.
 *
 * Layer: Frameworks & Drivers.
 *
 * Files live in the object's own SQLite storage through `@cloudflare/computer`'s
 * `Workspace`, not in the container: read/write/edit must keep working when
 * `wrangler dev` has no Docker, the image rolls back, or the container crashes.
 * The client reaches it through `__getWorkspaceStub()`, which `getWorkspace()`
 * dials once per conversation and then holds — the filesystem is an RPC target,
 * never a per-call client.
 *
 * The `WorkerJavaScriptBackend` runs the model's `exec` code here: same
 * `LOADER`, same `ExecEgressGateway` as `globalOutbound`, so the model writes
 * JavaScript against this workspace and the network still goes through
 * `assertEgressUrl`. The container backend arrives in phase 3.
 */
import { Workspace, type WorkspaceStub } from '@cloudflare/computer';
import { WorkerJavaScriptBackend } from '@cloudflare/computer/backends/worker-javascript';
import { DurableObject } from 'cloudflare:workers';

import type { Env } from './env';
import { EXEC_BACKEND_ID } from './workspace-ids';

/** Root the file tools see. */
const WORKSPACE_ROOT = '/workspace';

export { EXEC_BACKEND_ID } from './workspace-ids';

/**
 * The CPU budget one `exec` call gets; the platform kills the run at this.
 *
 * Two seconds is what the hand-rolled exec had, and what the smoke proves: a
 * `while (true)` dies in about that time while the session survives. Raising it
 * would change the refusal latency an operator sees, not the capability.
 */
const MAX_CPU_MS = 2_000;

/** Wall clock per `exec` call, matching the previous tool's ceiling. */
const EXEC_TIMEOUT_MS = 30_000;

/** The slice of the Worker Loader binding the runtime backend calls. */
interface RuntimeLoader {
  load(code: {
    compatibilityDate: string;
    compatibilityFlags?: string[];
    limits?: { cpuMs?: number };
    mainModule: string;
    modules: Record<string, string | { js?: string }>;
    globalOutbound?: Fetcher | null;
  }): { getEntrypoint(name?: string): unknown };
}

/** The exported egress entrypoint this object hands the backend as a `Fetcher`. */
interface WorkspaceExports {
  ExecEgressGateway(input: { props: { conversationId: string } }): Fetcher;
}

/**
 * The conversation a workspace object serves, from its own name.
 *
 * `workspaceName()` builds `ws:<userId>:<conversationId>`; the runtime props only
 * need the conversation, because the gateway keys its token by it.
 */
export function conversationIdFromWorkspaceName(
  name: string | undefined
): string | null {
  if (!name) return null;
  const cut = name.lastIndexOf(':');
  if (cut < 0 || cut === name.length - 1) return null;
  return name.slice(cut + 1);
}

/** What the quota check needs to know about one workspace. */
export interface WorkspaceStats {
  bytes: number;
  files: number;
}

/**
 * Whether an error means the object has no workspace tables at all.
 *
 * `dispose()` wipes the object's storage, so a later call against the same
 * instance (or a brand-new object that has never been written through) answers
 * SQLite's "no such table". That is the one failure that means "nothing is
 * stored"; any other error is an object that could not be reached, which its
 * caller must not read as "empty".
 */
export function isFreshWorkspaceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table/i.test(message);
}

export class ConversationWorkspace extends DurableObject<Env> {
  readonly workspace = new Workspace({
    storage: this.ctx.storage,
    backends: this.execBackends(),
  });

  /**
   * The JavaScript runtime, when this deployment can host one.
   *
   * No `LOADER` means no backend: the file tools still work (that is the point
   * of phase 1), and `createPiTools` simply offers no `exec`. The egress gateway
   * is the same exported entrypoint the hand-rolled exec worker used, so
   * `assertEgressUrl` keeps deciding and the secret never reaches the loaded
   * worker.
   */
  private execBackends(): WorkerJavaScriptBackend[] {
    const loader = this.env.LOADER;
    if (!loader) {
      console.log(
        JSON.stringify({
          scope: 'agent',
          event: 'workspace.backend_missing',
          reason: 'no LOADER binding',
        })
      );
      return [];
    }
    const conversationId = conversationIdFromWorkspaceName(this.ctx.id.name);
    if (!conversationId) return [];
    const exports = this.ctx.exports as unknown as WorkspaceExports;
    return [
      new WorkerJavaScriptBackend({
        // The binding's `load()` is optional in our `Env` (a test stub only
        // implements `get`); the platform always provides it.
        loader: loader as unknown as RuntimeLoader,
        id: EXEC_BACKEND_ID,
        root: WORKSPACE_ROOT,
        maxCpuMs: MAX_CPU_MS,
        defaultTimeoutMs: EXEC_TIMEOUT_MS,
        maxTimeoutMs: EXEC_TIMEOUT_MS,
        onInterrupt: 'fail',
        egress: {
          mode: 'http-gateway',
          gateway: exports.ExecEgressGateway({ props: { conversationId } }),
        },
      }),
    ];
  }

  /**
   * The handle `getWorkspace()` expects. `Workspace` is a local class, not an
   * `RpcTarget`, so this returns `workspace.stub()`: the workspace itself is not
   * serializable across the object boundary, and the client would fail on the
   * first call.
   */
  async __getWorkspaceStub(): Promise<WorkspaceStub> {
    await this.workspace.ready();
    return this.workspace.stub();
  }

  /**
   * Bytes and file count under `/workspace`, for the quota refusal.
   *
   * `fs.ls` walks the prefix recursively and returns files only, so the count is
   * exact; each path is stat'ed for its size.
   */
  async stats(): Promise<WorkspaceStats> {
    let files: string[];
    try {
      files = await this.workspace.fs.ls(WORKSPACE_ROOT);
    } catch (error) {
      // An object whose storage was wiped (`dispose()`) has no `Workspace`
      // tables left to list: zero files is the truth, and it is what the purge
      // proof has to read after the erase. Every other failure is real.
      if (isFreshWorkspaceError(error)) return { bytes: 0, files: 0 };
      throw error;
    }
    let bytes = 0;
    for (const path of files) {
      bytes += (await this.workspace.fs.stat(path)).size;
    }
    return { bytes, files: files.length };
  }

  /**
   * Drop the workspace's handles, then erase the files.
   *
   * `Workspace` names its teardown `close()`; there is no `dispose()`, and
   * closing it leaves the SQLite rows in place. A conversation `remove` and a
   * whole-account `purge` promise data is gone, so the object's storage is
   * wiped here — that is the only API a Durable Object has for it. Both calls
   * are safe to repeat: `close()` clears its handle maps first, and `deleteAll()`
   * on empty storage is a no-op.
   */
  async dispose(): Promise<void> {
    await this.workspace.close();
    // `cloudflare:workers` narrows `DurableObjectStorage` and omits `deleteAll`,
    // which the runtime does provide (workers-types: DurableObjectStorage.deleteAll).
    await (
      this.ctx.storage as unknown as { deleteAll(): Promise<void> }
    ).deleteAll();
  }
}
