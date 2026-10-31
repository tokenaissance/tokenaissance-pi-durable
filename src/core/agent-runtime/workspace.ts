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
 * Phase 1 has no backends. `WorkerJavaScriptBackend` arrives in phase 2 and the
 * container backend in phase 3, so `workspace.runtime` is empty for now and
 * `stats()` reads the local filesystem directly.
 */
import { Workspace, type WorkspaceStub } from '@cloudflare/computer';
import { DurableObject } from 'cloudflare:workers';

import type { Env } from './env';

/** Root the file tools see. */
const WORKSPACE_ROOT = '/workspace';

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
  readonly workspace = new Workspace({ storage: this.ctx.storage });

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
