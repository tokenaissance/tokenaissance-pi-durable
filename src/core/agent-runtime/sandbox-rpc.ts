/**
 * The RPC surface of the Sandbox Durable Object.
 *
 * Layer: Frameworks & Drivers.
 *
 * This file is the contract and nothing else: pure types, no imports, no platform
 * members. The object (`sandbox.ts`) implements it; the pi adapter (`sandbox-env.ts`),
 * the composition root (`agent-session.ts`) and the workspace route
 * (`routes/api/agent/sessions/$id/files.ts`) all import this one type. A method that
 * exists on only one side is then a type error rather than a cast, which is how the
 * route had drifted from the object it was calling.
 *
 * No method takes a `sessionId`. The object is addressed one per conversation
 * (`getByName("<userId>:<conversationId>")`, see `addressing.ts`), so the object's own
 * name already selects the workspace, the container and the R2 prefix. Carrying the id
 * as an argument let callers disagree about which one it was — the files route passed
 * the bare conversation id where the backup keys need the namespaced name — and the
 * implementation ignored it everywhere except the backup keys.
 */

/**
 * What ended a command.
 *
 * `exitCode` alone cannot say: a cancelled command and a timed-out one both end
 * without an exit status of their own, and the old code folded both into 124. The
 * status is what lets a caller tell "the user pressed Stop" from "the command ran
 * too long" without reading a message.
 */
export type ExecStatus = 'ok' | 'failed' | 'timeout' | 'cancelled';

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Whether the command succeeded, exited non-zero, timed out, or was cancelled. */
  status: ExecStatus;
}

/**
 * The answer to a workspace copy, in either direction.
 *
 * `reason` is diagnostic, not logic, except for the restore reasons the files route
 * branches on: `restore-failed` and `restore-list-failed` mean the files exist but
 * this read could not reach them, and an empty listing would then be a lie.
 */
export interface SyncResult {
  files: number;
  bytes: number;
  skipped: string[];
  reason?:
    | 'no-binding'
    | 'workspace-not-empty'
    | 'no-manifest'
    | 'restored'
    | 'restore-failed'
    | 'restore-list-failed'
    | 'empty-workspace-kept-backup'
    | 'collect-failed';
}

/** The options a command accepts over RPC; an `AbortSignal` cannot cross it. */
export interface SandboxExecOptions {
  timeoutMs?: number;
  env?: Record<string, string>;
  commandId?: string;
}

/** Everything a caller may ask the Sandbox object to do. */
export interface SandboxRpc {
  /** Run a command and wait for its exit status. */
  exec(argv: string[], opts?: SandboxExecOptions): Promise<ExecResult>;
  /**
   * Run a command, streamed as newline-delimited JSON frames:
   * `{"t":"out"}` / `{"t":"err"}` per stdout / stderr chunk, then
   * `{"t":"end","code":N,"status":"ok|failed|timeout|cancelled"}`.
   */
  execStream(
    argv: string[],
    opts?: SandboxExecOptions
  ): Promise<ReadableStream<Uint8Array>>;
  /**
   * Stop one command by the id it was started with.
   *
   * String in, boolean out: an `AbortSignal` cannot cross Durable Object RPC without
   * an experimental workerd flag, so cancellation is addressed by id instead.
   */
  killCommand(commandId: string): Promise<boolean>;
  /** Kill the commands this conversation still has running; returns how many. */
  killAll(): Promise<number>;

  readFile(path: string): Promise<{ body: Uint8Array; size: number }>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  stat(path: string): Promise<{ type: string; size: number }>;
  readDirectory(path: string): Promise<Array<{ name: string; type: string }>>;
  mkdir(path: string): Promise<void>;
  /** Rename inside one directory tree; cross-filesystem moves fail upstream. */
  rename(from: string, to: string): Promise<void>;

  /** Copy the workspace to R2. */
  syncUp(): Promise<SyncResult>;
  /** Copy the workspace back from R2, if this container's disk is empty. */
  syncDown(): Promise<SyncResult>;
  /** Bytes the container's `/workspace` occupies, for the upload quota. */
  workspaceBytes(): Promise<number>;
  /** Drop this conversation's backup; called when the conversation is removed. */
  removeBackup(): Promise<void>;
  /** Stop the container and clear the object's storage. */
  dispose(): Promise<void>;
}
