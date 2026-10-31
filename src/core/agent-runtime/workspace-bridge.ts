/**
 * The phase-1 bridge between the two file stores.
 *
 * Layer: Frameworks & Drivers.
 *
 * Phase 1 splits the filesystem in two: the file tools (`read`/`write`/`edit`/
 * `delete`) use the conversation's SQLite workspace, while `bash` still runs in
 * the container. Each store therefore misses what the other wrote:
 *
 * - A tool mutation must be mirrored into the container, or a later `bash cat`
 *   sees a stale file and `/files` (container-backed through phase 2) shows
 *   nothing.
 * - A workspace read must fall back to the container, or a file `bash` created
 *   is invisible to `read` — the migration would look like data loss.
 *
 * Both are best effort by contract. The workspace is authoritative for tool calls
 * (it keeps working when the container is asleep or broken), so a failed mirror
 * is logged and the caller still gets the workspace's result: a one-path
 * visibility gap that `exportWorkspace` retries later, never an error on a write
 * that actually landed. A miss found only in the container is copied into the
 * workspace before it is returned, so the next read is a hit.
 *
 * The filesystem surface is injected. That keeps the two RPC shapes out of this
 * module and makes the ordering testable with a recording stub: one workspace
 * write and one container write per mutation, one container read per miss.
 */

import { logAgent } from '@/server/agent/telemetry';

/** The workspace filesystem the bridge wraps. */
export interface BridgeWorkspaceFs {
  readFile(
    path: string,
    encoding?: 'utf8'
  ): Promise<string | Uint8Array | ReadableStream<Uint8Array>>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  rm(path: string, options?: { recursive?: boolean }): Promise<void>;
}

/** The container's filesystem, already bound to the conversation's sandbox. */
export interface BridgeContainerFs {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
}

/** What a mirror failure is reported as: diagnostic, not an error. */
export interface MirrorResult {
  mirrored: boolean;
  error?: string;
}

export interface BridgeLog {
  (
    event: 'computer.mirror_failed',
    data: { operation: string; path: string; reason: string }
  ): void;
}

export interface WorkspaceBridgeOptions {
  workspace: BridgeWorkspaceFs;
  container: BridgeContainerFs;
  /** Defaults to `logAgent`; tests record the event instead. */
  log?: BridgeLog;
}

/** The shape both stores use for "this path is not there". */
export function isMissingError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; message?: unknown };
  if (candidate.code === 'ENOENT') return true;
  return (
    typeof candidate.message === 'string' &&
    /\bENOENT\b|no such (?:file|path|directory)/i.test(candidate.message)
  );
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function toBytes(
  value: string | Uint8Array | ReadableStream<Uint8Array>
): Promise<Uint8Array> {
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  return new Uint8Array(await new Response(value).arrayBuffer());
}

const defaultLog: BridgeLog = (event, data) => logAgent(event, data);

export class WorkspaceBridge {
  private readonly workspace: BridgeWorkspaceFs;
  private readonly container: BridgeContainerFs;
  private readonly log: BridgeLog;

  constructor(options: WorkspaceBridgeOptions) {
    this.workspace = options.workspace;
    this.container = options.container;
    this.log = options.log ?? defaultLog;
  }

  /**
   * Write a file through both stores.
   *
   * The workspace write is the call that can fail: it is the authoritative copy,
   * so its error propagates and the container is not touched. The mirror never
   * fails the call.
   */
  write(path: string, content: string | Uint8Array): Promise<MirrorResult> {
    return this.mutate('write', path, content);
  }

  /** Same contract as `write`; separate so a mirror failure names the tool. */
  edit(path: string, content: string | Uint8Array): Promise<MirrorResult> {
    return this.mutate('edit', path, content);
  }

  /** Delete in both stores, container mirror best effort. */
  async delete(path: string): Promise<MirrorResult> {
    await this.workspace.rm(path, { recursive: true });
    return this.mirror('delete', path, () => this.container.remove(path));
  }

  /**
   * Read a file, importing it from the container on a workspace miss.
   *
   * A missing path is the only miss handled here. A permission error or a broken
   * RPC is a real failure and is rethrown: treating it as "try the container"
   * would hide a store that is down and could serve a stale copy.
   */
  async read(path: string): Promise<Uint8Array> {
    try {
      return await toBytes(await this.workspace.readFile(path));
    } catch (error) {
      if (!isMissingError(error)) throw error;
      const body = await this.container.readFile(path);
      // The container had the only copy; put it where the file tools look so the
      // next read is a hit (and so the export pass sees it).
      await this.workspace.writeFile(path, body);
      return body;
    }
  }

  /** `read` decoded as UTF-8, for the text-shaped tools. */
  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.read(path));
  }

  private async mutate(
    operation: 'write' | 'edit',
    path: string,
    content: string | Uint8Array
  ): Promise<MirrorResult> {
    await this.workspace.writeFile(path, content);
    return this.mirror(operation, path, () =>
      this.container.writeFile(path, content)
    );
  }

  private async mirror(
    operation: string,
    path: string,
    copy: () => Promise<void>
  ): Promise<MirrorResult> {
    try {
      await copy();
      return { mirrored: true };
    } catch (error) {
      const reason = describe(error);
      this.log('computer.mirror_failed', { operation, path, reason });
      return { mirrored: false, error: reason };
    }
  }
}
