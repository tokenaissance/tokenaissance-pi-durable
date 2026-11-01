/**
 * Sandbox Durable Object — the container host for tool execution.
 *
 * Layer: Frameworks & Drivers.
 *
 * One object per conversation (`getByName("<userId>:<conversationId>")`), one container
 * per object,
 * and the container's `/workspace` *is* the workspace — there is no
 * per-conversation subdirectory (M2 drew 1 user : 1 object : 1 container with
 * `/workspace/<sessionId>`; that granularity changed and the drawing did not).
 *
 * `@cloudflare/sandbox@1.0.3` deliberately ships no DO class: since 1.0 the
 * application owns the container (`this.ctx.container`) and the package only
 * provides `Files` / `S3Mount` / `DirectoryBackup` on top of it. So this class
 * starts and owns the container, and every RPC method is a thin, validated
 * wrapper — no tool logic lives in this layer.
 *
 * Invariants taken from the source-verified M2 drawing:
 * - `Files` does not sandbox paths, so this object pins `/workspace` and
 *   rejects `..` / absolute escapes on every path argument, and refuses a path
 *   that reaches one of them through a symlink.
 * - `container.exec` resolves as soon as the process starts and has no
 *   `timeout` option, so we build an `AbortController` per call.
 * - `setInactivityTimeout` is per instance and not inherited: set it after
 *   `start()` and again from the constructor.
 */

import { logAgent, logAgentError } from '@/server/agent/telemetry';
import { Files } from '@cloudflare/sandbox';
import { DurableObject } from 'cloudflare:workers';

import type { SandboxEnv } from './env';
import type {
  ExecResult,
  ExecStatus,
  SandboxRpc,
  SyncResult,
} from './sandbox-rpc';
import {
  collectWorkspace,
  escapingType,
  findSymlink,
  joinPath,
  manifestKey,
  newerThanBackup,
  parseDuBytes,
  pathComponents,
  resumeIndex,
  shouldWriteManifest,
  skipDirectory,
  workspaceKey,
  type BackupFile,
  type BackupManifest,
  type RestoreWatermark,
} from './workspace-backup';

/** How long an idle container is kept alive (drawing: 官方示例 10 分钟). */
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Default per-command timeout. The platform has none of its own, and the
 * drawing sets 30s: a tool call is a single command, not a job.
 *
 * 30s also keeps the turn recoverable — pi receives a timeout result and can
 * retry with a narrower command or move the work to a background process —
 * and keeps one long command from holding the object's single event loop.
 * Override per call when a specific tool legitimately needs longer.
 */
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;

/** Workspace root; every session gets a directory under it. */
const WORKSPACE_ROOT = '/workspace';

/** The conventional shell status for a command interrupted by SIGINT. */
const CANCELLED_EXIT_CODE = 130;

/** The conventional status for a command killed by its own timeout. */
const TIMEOUT_EXIT_CODE = 124;

/** Why a command's controller was aborted; stored as the signal's reason. */
type AbortCause = 'timeout' | 'cancelled';

function abortCause(signal: AbortSignal): AbortCause {
  return signal.reason === 'timeout' ? 'timeout' : 'cancelled';
}

function statusFor(exitCode: number): ExecStatus {
  return exitCode === 0 ? 'ok' : 'failed';
}

function cancelledResult(): ExecResult {
  return {
    exitCode: CANCELLED_EXIT_CODE,
    stdout: '',
    stderr: 'Command cancelled',
    status: 'cancelled',
  };
}

function timedOutResult(timeoutMs: number): ExecResult {
  return {
    exitCode: TIMEOUT_EXIT_CODE,
    stdout: '',
    stderr: `Command timed out after ${timeoutMs}ms`,
    status: 'timeout',
  };
}

/** The stderr a terminal frame carries: what the child wrote, then the reason. */
function stderrWithReason(stderr: string, message: string): string {
  return stderr ? `${stderr}\n${message}` : message;
}

/**
 * A command this object started and has not seen exit.
 *
 * One shape for both teardown (`killAll` walks the objects) and cancellation (a caller
 * looks one up by id): the process is what SIGKILL reaches, and the controller is the
 * signal the container was started with.
 */
interface RunningCommand {
  process: ExecProcess;
  controller: AbortController;
}

/** Thrown for a path that leaves the session workspace. */
export class OutsideWorkspaceError extends Error {
  constructor(path: string) {
    super(`Path escapes the session workspace: ${path}`);
    this.name = 'OutsideWorkspaceError';
  }
}

export class Sandbox extends DurableObject<SandboxEnv> implements SandboxRpc {
  constructor(ctx: DurableObjectState, env: SandboxEnv) {
    super(ctx, env);
    // A fresh instance starts with no container, but the object may have been
    // evicted while the container kept running: re-arm the timeout so the
    // instance we hand out is the instance that gets reclaimed.
    const container = this.ctx.container;
    if (container?.running) this.armInactivityTimeout(container);
  }

  /**
   * The in-flight `setInactivityTimeout` call, if one was made.
   *
   * `setInactivityTimeout` is async in the platform (the local shim used to
   * declare it `void`). Both call sites are synchronous — the constructor cannot
   * await, and `container()` stays sync so `files()` can build on it — so the
   * promise is remembered and awaited by `dispose()` before `deleteAll()`.
   */
  private inactivityTimeout: Promise<void> | null = null;

  private armInactivityTimeout(container: Container): void {
    // A timeout that could not be armed is not a reason to break a running
    // container, but it is a fact an operator should see. `dispose()` still
    // waits for the attempt to settle.
    this.inactivityTimeout = container
      .setInactivityTimeout(INACTIVITY_TIMEOUT_MS)
      .catch((error: unknown) => {
        logAgentError('sandbox.inactivity_timeout_failed', error);
      });
  }

  /** The container, started on first use in this instance. */
  private container(): Container | undefined {
    const container = this.ctx.container;
    if (!container) return undefined;
    if (!container.running) {
      container.start({
        image: container.images.sandbox,
        instance: 'lite',
        // The agent is a coding agent: `npm install`, fetching a doc page and
        // calling an API are ordinary work. Without this the container has no
        // outbound network at all and every such attempt fails on DNS.
        //
        // Tradeoff, recorded deliberately: a sandbox with internet can read
        // whatever the prompt puts in front of it and send it out. Each user gets
        // their own container and no credentials are mounted into it, so the
        // exposure is the user's own workspace plus whatever they ask for.
        enableInternet: true,
      });
      this.armInactivityTimeout(container);
    }
    return container;
  }

  /** Throws a readable error instead of silently degrading to a local VFS. */
  private requireContainer(): Container {
    const container = this.container();
    if (!container) {
      throw new Error(
        'The sandbox container is not configured: declare a `containers` entry for the Sandbox class in wrangler.jsonc'
      );
    }
    return container;
  }

  private files(): Files {
    return new Files(this.requireContainer());
  }

  /**
   * The R2 prefix this object owns: its own name, `<userId>:<conversationId>`.
   *
   * The object is addressed by that name (`addressing.ts`), so this is the same value
   * every caller used to pass in — with no way for the two to disagree, which is how
   * the files route came to send the bare conversation id to one method and the
   * namespaced name to another.
   */
  private get workspaceId(): string {
    const name = this.ctx.id.name;
    if (!name) {
      throw new Error(
        'The Sandbox object must be named "<userId>:<conversationId>" (addressing.ts)'
      );
    }
    return name;
  }

  /**
   * The workspace root.
   *
   * One container serves one conversation, so the container's `/workspace` *is* the
   * workspace — there is no per-conversation subdirectory, and no parent directory
   * for a run to escape into.
   */
  workspaceDir(): string {
    return WORKSPACE_ROOT;
  }

  /** Absolute path inside the workspace; anything else is refused. */
  workspacePath(path: string): string {
    if (path.includes('\0')) throw new OutsideWorkspaceError(path);
    const absolute = path.startsWith('/')
      ? path
      : `${WORKSPACE_ROOT}/${path.replace(/^\.\//, '')}`;
    const normalized = normalize(absolute);
    if (
      normalized !== WORKSPACE_ROOT &&
      !normalized.startsWith(`${WORKSPACE_ROOT}/`)
    ) {
      throw new OutsideWorkspaceError(path);
    }
    return normalized;
  }

  /** Create the workspace if missing. */
  async ensureWorkspace(): Promise<string> {
    const dir = this.workspaceDir();
    const files = this.files();
    try {
      await files.stat(dir);
    } catch {
      await files.mkdir(dir, { recursive: true });
    }
    return dir;
  }

  /**
   * Run a command in the session workspace.
   *
   * `timeoutMs` is enforced with our own abort controller because the platform
   * has none, and a timed-out process is killed explicitly.
   */
  /**
   * Processes this object started and has not seen exit.
   *
   * One object is one conversation, so one set is enough: `killAll` needs them at
   * teardown. A single command is stopped through `killCommand`, by the id its caller
   * chose. The controller travels with the process because teardown has to abort it as
   * well as signal the child: a command that never registered an id has no other route.
   */
  private readonly running = new Set<RunningCommand>();

  /**
   * Commands a caller can still stop, keyed by the id it supplied.
   *
   * Cancellation from pi is an RPC by id, not an `AbortSignal`: workerd serializes an
   * AbortSignal over Durable Object RPC only with the experimental
   * `enable_abortsignal_rpc` flag, and a string needs no flag.
   */
  private readonly commands = new Map<string, RunningCommand>();

  /**
   * Stops that arrived before their command registered.
   *
   * The caller dispatches `exec` and its abort listener in the same turn, so the stop
   * and the start can reach this object in either order. A stop that found nothing is
   * remembered here and applied the moment the command appears. A stop for an id that
   * never starts stays behind — one string per cancelled call, and the caller uses a
   * fresh UUID each time, so it cannot affect another command.
   */
  private readonly stopped = new Set<string>();

  private track(command: RunningCommand): () => void {
    this.running.add(command);
    return () => {
      this.running.delete(command);
    };
  }

  /**
   * Stop one command by the id its caller supplied; true when it was still running.
   *
   * String in, boolean out: both are serializable over Durable Object RPC. The
   * controller is aborted before the kill so `exec`/`execStream` unwind through the
   * same path as a timeout, and the explicit kill covers a child that ignores it.
   */
  async killCommand(commandId: string): Promise<boolean> {
    const command = this.commands.get(commandId);
    if (!command) {
      // The stop may have beaten the start; `registerCommand` applies it then.
      this.stopped.add(commandId);
      return false;
    }
    this.commands.delete(commandId);
    // A caller's stop is a cancellation, never a timeout: the reason is what
    // `exec`/`execStream` read when they unwind.
    command.controller.abort('cancelled');
    try {
      command.process.kill();
    } catch {
      // Already gone.
    }
    return true;
  }

  /**
   * Register a command for `killCommand`, honouring a stop that arrived first.
   *
   * The returned release must run in the caller's `finally`, so an id is never left
   * behind for a command that has exited. The same object that `track` holds is filed
   * here, so teardown can drop the id of a command it just killed.
   */
  private registerCommand(
    commandId: string | undefined,
    command: RunningCommand
  ): () => void {
    if (!commandId) return () => {};
    this.commands.set(commandId, command);
    if (this.stopped.delete(commandId)) {
      command.controller.abort('cancelled');
      try {
        command.process.kill();
      } catch {
        // Already gone.
      }
    }
    return () => {
      this.commands.delete(commandId);
      this.stopped.delete(commandId);
    };
  }

  /**
   * Kill every command this conversation still has running; returns how many were
   * signalled.
   *
   * Teardown only — `dispose` and `cleanup`, never one request. Each command is aborted
   * first, then killed: the abort is the path `exec`/`execStream` unwind through and the
   * signal the container was started with, and the kill covers a child that ignores it.
   * Killing is best effort: a process that exited a moment ago is gone, not an error, and
   * a kill that fails is logged rather than thrown — teardown must still reach
   * `destroy()` and `deleteAll()`.
   */
  async killAll(): Promise<number> {
    let killed = 0;
    for (const command of [...this.running]) {
      command.controller.abort('cancelled');
      try {
        command.process.kill();
        killed += 1;
      } catch (error) {
        // The child may have exited already, or the container may be unreachable. Either
        // way the conversation is still being torn down; record it and carry on.
        logAgentError('sandbox.kill_failed', error, {
          pid: command.process.pid,
        });
      }
    }
    // The ids go with the processes; a later `killCommand` must not abort a
    // controller for a command this teardown just killed.
    for (const [commandId, command] of this.commands) {
      if (this.running.has(command)) this.commands.delete(commandId);
    }
    this.running.clear();
    return killed;
  }

  /**
   * Abort `controller` when the caller's signal does.
   *
   * A command can end two ways: its own timeout, or the run being cancelled. Both
   * have to reach the same controller, because that is the signal the container was
   * started with. Returns the detach; removing it is the caller's `finally`.
   *
   * `opts.signal` is for callers in this isolate. An AbortSignal cannot cross Durable
   * Object RPC without workerd's experimental `enable_abortsignal_rpc` flag, so pi's
   * cancellation travels as a `commandId` plus `killCommand` instead; see
   * `ContainerExecutionEnv`.
   */
  private linkAbort(
    controller: AbortController,
    signal: AbortSignal | undefined
  ): () => void {
    if (!signal) return () => {};
    // `addEventListener` on an already-aborted signal never fires.
    if (signal.aborted) {
      controller.abort('cancelled');
      return () => {};
    }
    // A caller's signal means the run was cancelled, not that the command's own
    // timeout fired.
    const abort = () => controller.abort('cancelled');
    signal.addEventListener('abort', abort, { once: true });
    return () => signal.removeEventListener('abort', abort);
  }

  /**
   * Run a command and stream its output as it arrives.
   *
   * The drawing's tool sequence expects `tool_execution_update` to carry output
   * while a command runs, but `exec()` only returns once the process has exited,
   * so a slow command looked like a hang. This is the streaming counterpart.
   *
   * Frames are newline-delimited JSON so one byte stream can carry both the text
   * and the final status (DO RPC streams bytes only — no objects):
   *
   *   {"t":"out","d":"<stdout chunk>"}
   *   {"t":"err","d":"<stderr chunk>"}
   *   {"t":"end","code":<exit code>,"status":"<status>","stderr":"<all stderr>","message":"<reason>"}
   *
   * stdout and stderr are separate frame types because the host gives them as
   * separate streams; folding them into one anonymous channel loses which one a
   * line came from. `end.stderr` repeats the full stderr for a consumer that did
   * not keep the `err` frames, and `message` carries why a command ended when it
   * had no exit status of its own (timeout or cancellation).
   */
  async execStream(
    argv: string[],
    opts: {
      timeoutMs?: number;
      env?: Record<string, string>;
      signal?: AbortSignal;
      commandId?: string;
    } = {}
  ): Promise<ReadableStream<Uint8Array>> {
    const dir = await this.ensureWorkspace();
    const container = this.requireContainer();

    const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const controller = new AbortController();
    const process = await container.exec(argv, {
      cwd: dir,
      // A login shell (`bash -lc`) chdirs to $HOME, which put every file the agent
      // wrote with bash in /root — outside the workspace `read`/`write` are pinned
      // to, so the tools disagreed about where the work lived.
      env: { HOME: dir, ...opts.env },
      signal: controller.signal,
    });

    const command: RunningCommand = { process, controller };
    const untrack = this.track(command);
    const release = this.registerCommand(opts.commandId, command);

    const encoder = new TextEncoder();
    let stderr = '';
    let settled = false;

    const frame = (value: unknown) =>
      encoder.encode(`${JSON.stringify(value)}\n`);

    return new ReadableStream<Uint8Array>({
      start: async (stream) => {
        const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
        // Wired here so the listener lives exactly as long as the timer above, and is
        // removed in the same `finally`.
        const detach = this.linkAbort(controller, opts.signal);
        const send = (value: unknown) => {
          if (settled) return;
          try {
            stream.enqueue(frame(value));
          } catch {
            // The consumer closed the stream first; `cancel` owns the teardown.
            settled = true;
          }
        };
        try {
          const pump = async (
            source: ReadableStream<Uint8Array> | null,
            type: 'out' | 'err'
          ) => {
            const reader = source?.getReader();
            if (!reader) return;
            // One decoder per stream: stdout and stderr are independent byte streams,
            // and sharing a decoder lets a split character on one pick up the other's
            // state.
            const decoder = new TextDecoder();
            const emit = (text: string) => {
              if (!text) return;
              if (type === 'err') stderr += text;
              send({ t: type, d: text });
            };
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              emit(decoder.decode(value, { stream: true }));
            }
            // Flush a character that ended exactly on the final chunk boundary.
            emit(decoder.decode());
          };

          // An abort can close the streams normally instead of making a read throw.
          // Race them so a killed command reports its reason promptly, and then
          // check the controller before trusting the process's signal-derived code.
          await Promise.race([
            Promise.all([
              pump(process.stdout, 'out'),
              pump(process.stderr, 'err'),
            ]),
            new Promise<never>((_resolve, reject) => {
              if (controller.signal.aborted) {
                reject(new Error('aborted'));
                return;
              }
              controller.signal.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true }
              );
            }),
          ]);

          // The command is over; a timeout firing from here on would mislabel it.
          clearTimeout(timer);
          if (controller.signal.aborted) {
            const cause = abortCause(controller.signal);
            const message =
              cause === 'timeout'
                ? `Command timed out after ${timeoutMs}ms`
                : 'Command cancelled';
            send({
              t: 'end',
              code:
                cause === 'timeout' ? TIMEOUT_EXIT_CODE : CANCELLED_EXIT_CODE,
              status: cause,
              stderr: stderrWithReason(stderr, message),
              message,
            });
            settled = true;
            stream.close();
            return;
          }

          // The process's own exit code, not an inference from "nothing threw".
          // `output()` is deliberately not used here: consuming the streams and then
          // aggregating them again is undefined behaviour in the host, and an
          // aggregate failure used to be reported as exit 0.
          let exitCode = 1;
          try {
            const reported = await process.exitCode;
            if (Number.isFinite(reported)) exitCode = reported;
          } catch {
            // No exit status means failure; never invent success.
          }
          send({
            t: 'end',
            code: exitCode,
            status: statusFor(exitCode),
            stderr,
          });
          settled = true;
          stream.close();
        } catch (error) {
          const cause = controller.signal.aborted
            ? abortCause(controller.signal)
            : undefined;
          if (cause) {
            try {
              process.kill();
            } catch {
              // Already gone.
            }
          }
          const code =
            cause === 'timeout'
              ? TIMEOUT_EXIT_CODE
              : cause === 'cancelled'
                ? CANCELLED_EXIT_CODE
                : 1;
          const status: ExecStatus = cause ?? 'failed';
          const message =
            cause === 'timeout'
              ? `Command timed out after ${timeoutMs}ms`
              : cause === 'cancelled'
                ? 'Command cancelled'
                : error instanceof Error
                  ? error.message
                  : String(error);
          send({
            t: 'end',
            code,
            status,
            stderr: stderrWithReason(stderr, message),
            message,
          });
          settled = true;
          stream.close();
        } finally {
          clearTimeout(timer);
          detach();
          untrack();
          release();
        }
      },
      cancel: () => {
        settled = true;
        // The consumer no longer wants the output; stop the child too, or a long
        // command would keep running with nowhere to write.
        controller.abort('cancelled');
        untrack();
        release();
        try {
          process.kill();
        } catch {
          // Already gone.
        }
      },
    });
  }

  async exec(
    argv: string[],
    opts: {
      timeoutMs?: number;
      env?: Record<string, string>;
      signal?: AbortSignal;
      commandId?: string;
    } = {}
  ): Promise<ExecResult> {
    const dir = await this.ensureWorkspace();
    const container = this.requireContainer();

    const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const controller = new AbortController();
    // The timeout and the caller's signal share one controller: it is the signal the
    // container was started with, so either one reaches the child.
    const detach = this.linkAbort(controller, opts.signal);
    const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
    let process: ExecProcess | undefined;
    let untrack: (() => void) | undefined;
    let release: (() => void) | undefined;
    try {
      process = await container.exec(argv, {
        cwd: dir,
        env: { HOME: dir, ...opts.env },
        signal: controller.signal,
      });
      const command: RunningCommand = { process, controller };
      untrack = this.track(command);
      release = this.registerCommand(opts.commandId, command);
      const { exitCode, stdout, stderr } = await process.output();
      // The command is over; a timeout firing from here on would mislabel it.
      clearTimeout(timer);
      const output = new TextDecoder().decode(stdout);
      const errorOutput = new TextDecoder().decode(stderr);
      // The abort can also let `output()` resolve with a signal-derived code
      // instead of rejecting. The controller's reason is still what happened.
      if (controller.signal.aborted) {
        const cause = abortCause(controller.signal);
        const message =
          cause === 'timeout'
            ? `Command timed out after ${timeoutMs}ms`
            : 'Command cancelled';
        return {
          exitCode:
            cause === 'timeout' ? TIMEOUT_EXIT_CODE : CANCELLED_EXIT_CODE,
          stdout: output,
          stderr: errorOutput ? `${errorOutput}\n${message}` : message,
          status: cause,
        };
      }
      return {
        exitCode,
        stdout: output,
        stderr: errorOutput,
        status: statusFor(exitCode),
      };
    } catch (error) {
      if (controller.signal.aborted) {
        // The abort alone does not necessarily stop the child; kill it too.
        try {
          process?.kill();
        } catch {
          // Already gone.
        }
        // The controller's reason is the only thing that distinguishes a stop
        // from a timeout; both used to be reported as 124.
        return abortCause(controller.signal) === 'timeout'
          ? timedOutResult(timeoutMs)
          : cancelledResult();
      }
      // `output()` can fail after the child has already exited. The exit code
      // promise is still the process's own result; a transport error must not
      // erase a command that actually ran and failed.
      if (process) {
        try {
          const reported = await process.exitCode;
          if (Number.isFinite(reported)) {
            return {
              exitCode: reported,
              stdout: '',
              stderr: error instanceof Error ? error.message : String(error),
              status: statusFor(reported),
            };
          }
        } catch {
          // No exit status either; the transport failure is the result.
        }
      }
      throw error;
    } finally {
      clearTimeout(timer);
      detach();
      untrack?.();
      release?.();
    }
  }

  /** Read a file. Upstream answers with a plain `Response`: no ranges, no headers. */
  /**
   * Refuse to follow a symlink, at any depth.
   *
   * The workspace is the container's `/workspace`, and a symlink is the one way a path that
   * looks inside it can read or overwrite something outside. `lstat` is used rather than
   * `stat` for exactly that reason: `stat` follows the link and reports a harmless file.
   */
  private async assertNoSymlink(path: string): Promise<void> {
    const linked = await findSymlink(path, async (component) => {
      const info = await this.files().lstat(this.workspacePath(component));
      return { type: String(info.type) };
    });
    if (linked) throw new Error(`symlink refused: ${linked}`);
  }

  /**
   * The absolute path for a workspace-relative one, symlink-checked on the way.
   *
   * `workspacePath` normalises the string; only `lstat` can say whether following it
   * would leave the workspace. Every file operation goes through this pair, so no
   * method can honour one guard and forget the other.
   */
  private async resolveGuarded(path: string): Promise<string> {
    await this.assertNoSymlink(path);
    return this.workspacePath(path);
  }

  async readFile(path: string): Promise<{ body: Uint8Array; size: number }> {
    const target = await this.resolveGuarded(path);
    const response = await this.files().readFile(target);
    const body = new Uint8Array(await response.arrayBuffer());
    return { body, size: body.byteLength };
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    const target = await this.resolveGuarded(path);
    // `Files.writeFile` requires the parent to exist; the tool path creates it itself and
    // the restore path did not, which failed on every file inside a directory.
    const parent = target.slice(0, target.lastIndexOf('/')) || WORKSPACE_ROOT;
    await this.files()
      .mkdir(parent, { recursive: true })
      .catch(() => {});
    // Stage then rename: a reader (the preview route, a restore) must never see a
    // half-written file, and `Files.writeFile` is not atomic. The staging name is a
    // separate path and can be a pre-placed symlink of its own, which `writeFile`
    // would follow out of the workspace — check it like any other target.
    await this.assertNoSymlink(`${target}.tmp`);
    await this.files().writeFile(`${target}.tmp`, content);
    await this.files().rename(`${target}.tmp`, target);
  }

  async stat(path: string): Promise<{ type: string; size: number }> {
    const target = await this.resolveGuarded(path);
    const info = await this.files().stat(target);
    return { type: String(info.type), size: Number(info.size) };
  }

  /**
   * Last write time of a workspace path in ms, or null when it is not there.
   *
   * `stat` (the RPC pi uses) reports only type and size; the restore needs the time
   * to decide whether overwriting a path would destroy a file written after the
   * backup was taken. A path that cannot be inspected reads as absent here.
   */
  async lastModified(path: string): Promise<number | null> {
    try {
      const target = await this.resolveGuarded(path);
      const info = await this.files().stat(target);
      return info.modifiedAt.getTime();
    } catch {
      return null;
    }
  }

  async readDirectory(
    path: string
  ): Promise<Array<{ name: string; type: string }>> {
    const target = await this.resolveGuarded(path);
    const entries = await this.files().readDirectory(target);
    return entries.map((entry) => ({
      name: entry.name,
      type: String(entry.type),
    }));
  }

  async mkdir(path: string): Promise<void> {
    const target = await this.resolveGuarded(path);
    await this.files().mkdir(target, { recursive: true });
  }

  async remove(path: string): Promise<void> {
    const target = await this.resolveGuarded(path);
    await this.files().remove(target, { recursive: true });
  }

  /**
   * Rename inside one directory tree. Cross-filesystem moves fail with EXDEV
   * upstream, so callers that edit a file must stage a sibling temp file first.
   */
  async rename(from: string, to: string): Promise<void> {
    const source = await this.resolveGuarded(from);
    const destination = await this.resolveGuarded(to);
    await this.files().rename(source, destination);
  }

  /** Stop the container; the next call restarts it from the image. */
  async destroy(): Promise<void> {
    // `destroy()` resolves when the container has actually stopped; the shim used
    // to type it `void`, so not awaiting it let `dispose()` clear storage while
    // the container was still running.
    if (this.ctx.container?.running) await this.ctx.container.destroy();
  }

  /**
   * Copy the workspace to R2.
   *
   * Runs after a run finishes, when the conversation is quiet: the cost is paid between
   * requests instead of during one. Failure is reported, never thrown at the caller — a
   * conversation that worked should not fail because a backup did not.
   */
  async syncUp(): Promise<SyncResult> {
    // The object's own name is the R2 prefix; see `workspaceId`.
    const sessionId = this.workspaceId;
    const bucket = this.env.BACKUPS;
    const skipped: string[] = [];
    if (!bucket)
      return { files: 0, bytes: 0, skipped: [], reason: 'no-binding' };

    // The walk, the skip rules and the caps live in `collectWorkspace`, which is tested
    // without a container.
    const collected = await collectWorkspace(
      {
        list: (path) => this.readDirectory(path),
        read: async (path) => (await this.readFile(path)).body,
      },
      {}
    );
    const files: BackupFile[] = collected.files.map(({ path, size }) => ({
      path,
      size,
    }));
    const bytes = collected.bytes;
    skipped.push(...collected.skipped);
    // Read before anything is written: an empty `files` has two causes and only one of
    // them is safe to record. A prior manifest outweighs the reason below — it is the only
    // copy of the work, and the guard exists because it was once destroyed.
    const existingManifest =
      files.length === 0 ? await bucket.get(manifestKey(sessionId)) : null;
    if (!shouldWriteManifest(files.length, Boolean(existingManifest))) {
      // An empty workspace is usually "the container restarted and nothing has been
      // restored yet", not "the user deleted every file". Writing this manifest would
      // destroy the only copy of the work — it happened once, on a run whose restore had
      // already failed, and the backup was gone before anyone noticed.
      return {
        files: 0,
        bytes: 0,
        skipped,
        reason: 'empty-workspace-kept-backup',
      };
    }
    if (!collected.walked) {
      // The container could not be listed, so "no files" here means "could not look", and
      // there is no prior backup to protect. Writing the manifest anyway would record a
      // state nobody observed. Nothing is written, not even the files that did come back:
      // a manifest is what a restore obeys, and a partial one is a lossy one.
      return {
        files: 0,
        bytes: 0,
        skipped,
        reason: 'collect-failed',
      };
    }
    for (const file of collected.files) {
      await bucket.put(workspaceKey(sessionId, file.path), file.body);
    }
    const manifest: BackupManifest = {
      version: 1,
      savedAt: new Date().toISOString(),
      files,
    };
    // Written last: a manifest listing a file that was never stored would fail the restore
    // on a path that does not exist.
    await bucket.put(manifestKey(sessionId), JSON.stringify(manifest));

    return { files: files.length, bytes, skipped };
  }

  /** Where a restore of this conversation stopped, if one did. */
  private restoreKey(sessionId: string): string {
    return `restore:${sessionId}`;
  }

  private async restoreWatermark(
    sessionId: string
  ): Promise<RestoreWatermark | undefined> {
    return this.ctx.storage.get<RestoreWatermark>(this.restoreKey(sessionId));
  }

  private async saveRestoreWatermark(
    sessionId: string,
    watermark: RestoreWatermark
  ): Promise<void> {
    await this.ctx.storage.put(this.restoreKey(sessionId), watermark);
  }

  private async clearRestoreWatermark(sessionId: string): Promise<void> {
    await this.ctx.storage.delete(this.restoreKey(sessionId));
  }

  /**
   * Copy the workspace back, if this container's disk is empty.
   *
   * Runs before a prompt is submitted. An instance that is still warm keeps its files and
   * is left alone — restoring over a live workspace would resurrect deleted files. The one
   * exception is a restore that stopped halfway: it is resumed from the watermark this
   * object persists for exactly that case, because re-walking would re-write files the
   * restore already landed and could overwrite what a later run wrote.
   */
  async syncDown(): Promise<SyncResult> {
    const sessionId = this.workspaceId;
    const bucket = this.env.BACKUPS;
    if (!bucket)
      return { files: 0, bytes: 0, skipped: [], reason: 'no-binding' };

    let existing: Array<{ name: string; type: string }>;
    try {
      existing = await this.readDirectory('.');
    } catch (error) {
      // An unlistable workspace is not an empty one. The old `catch(() => [])` turned a
      // dead container into "nothing to restore", so every file was then skipped for its
      // own reason and the result still looked like a restore that had run. Fail here,
      // with a reason that names the side that broke, and log it.
      logAgentError('session.restore_list_failed', error, { sessionId });
      return {
        files: 0,
        bytes: 0,
        skipped: [
          `listing failed: ${error instanceof Error ? error.message : String(error)}`,
        ],
        reason: 'restore-list-failed',
      };
    }

    const watermark = await this.restoreWatermark(sessionId);
    // A warm workspace keeps its files. A watermark means the files that are there may be
    // the first half of this restore, so it is not warm — it is unfinished.
    if (!watermark && existing.length > 0) {
      return { files: 0, bytes: 0, skipped: [], reason: 'workspace-not-empty' };
    }

    const object = await bucket.get(manifestKey(sessionId));
    if (!object)
      return { files: 0, bytes: 0, skipped: [], reason: 'no-manifest' };
    const manifest = JSON.parse(await object.text()) as BackupManifest;
    if (manifest.version !== 1) {
      return { files: 0, bytes: 0, skipped: ['unknown manifest version'] };
    }

    // A marker is a resume point only while the files it claims are still on disk. A
    // fresh container has none of them, so an empty workspace re-walks the manifest from
    // the top; resuming there would leave every entry before the marker missing.
    const start =
      existing.length > 0 ? resumeIndex(manifest, watermark, sessionId) : 0;
    if (start === 0 && existing.length > 0) {
      // The marker belongs to another backup (or is unusable), and this workspace is
      // not a half-restored one. Leave it alone; the marker would only misdirect the
      // next boot.
      await this.clearRestoreWatermark(sessionId);
      return { files: 0, bytes: 0, skipped: [], reason: 'workspace-not-empty' };
    }
    if (manifest.files.length > 0 && start >= manifest.files.length) {
      // The restore finished before the object died, but the marker was not cleared.
      await this.clearRestoreWatermark(sessionId);
      return { files: 0, bytes: 0, skipped: [], reason: 'workspace-not-empty' };
    }
    if (start > 0) {
      logAgent('session.restore_resumed', {
        sessionId,
        from: start,
        total: manifest.files.length,
      });
    } else {
      // Written before the first file: a crash after landing one file still leaves a
      // marker, so the next boot resumes instead of treating the workspace as warm.
      await this.saveRestoreWatermark(sessionId, {
        savedAt: manifest.savedAt,
        restored: 0,
        lastKey: null,
      });
    }

    let restored = 0;
    let bytes = 0;
    const skipped: string[] = [];
    // Only a workspace that already holds files can have one at a manifest path. An
    // empty root means nothing is anywhere under it, so the cold path skips the stat.
    const mayExist = existing.length > 0;
    for (let index = start; index < manifest.files.length; index += 1) {
      const file = manifest.files[index];
      const modifiedAt = mayExist ? await this.lastModified(file.path) : null;
      if (newerThanBackup(modifiedAt, manifest.savedAt)) {
        // Newer than the snapshot: something wrote this after the backup (a later run,
        // or an earlier attempt of this restore). The backup is the stale copy.
        skipped.push(`${file.path} (newer than the backup)`);
      } else {
        const stored = await bucket.get(workspaceKey(sessionId, file.path));
        if (!stored) {
          skipped.push(file.path);
        } else {
          const body = new Uint8Array(await stored.arrayBuffer());
          try {
            await this.writeFile(file.path, body);
            restored += 1;
            bytes += body.byteLength;
          } catch (error) {
            // Count only what landed: a file that failed to write is not restored, and
            // reporting it as both restored and skipped hid the failure once already.
            skipped.push(
              `${file.path}: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
      }
      // After the file, so a crash between the two only redoes this one — which the
      // timestamp check then leaves alone.
      await this.saveRestoreWatermark(sessionId, {
        savedAt: manifest.savedAt,
        restored: index + 1,
        lastKey: workspaceKey(sessionId, file.path),
      });
    }
    // Completed: a marker left behind would make the next boot skip a fresh restore.
    await this.clearRestoreWatermark(sessionId);

    if (restored === 0 && manifest.files.length > 0) {
      // The shape that reads as success everywhere else: a restore that moved nothing.
      logAgentError(
        'session.restore_failed',
        new Error(`restored 0 of ${manifest.files.length} files`),
        { sessionId, skippedCount: skipped.length }
      );
    }
    return {
      files: restored,
      bytes,
      skipped,
      reason: restored > 0 ? 'restored' : 'restore-failed',
    };
  }

  /**
   * Bytes the workspace occupies on the container's disk.
   *
   * Measured with `du`, not summed over `readFile`: the container can hold a 900 MB dataset
   * that no read would touch, and the point is to notice it before the disk fills.
   */
  async workspaceBytes(): Promise<number> {
    const result = await this.exec(['du', '-sb', '/workspace']);
    return parseDuBytes(result.stdout);
  }

  /** Drop a conversation's backup; called when the conversation is removed. */
  async removeBackup(): Promise<void> {
    const sessionId = this.workspaceId;
    const bucket = this.env.BACKUPS;
    if (!bucket) return;
    const prefix = `workspaces/${sessionId}/`;
    // One `list` answers with a page, not the prefix, and R2 deletes one key per call.
    // Deleting only the first page left the rest in the bucket, where a later restore
    // would bring a removed conversation back. Keep listing until the prefix is empty:
    // each pass deletes a page, and the next list answers with what is left.
    for (;;) {
      const listed = await bucket.list({ prefix });
      if (listed.objects.length === 0) return;
      for (const object of listed.objects) await bucket.delete(object.key);
    }
  }

  /**
   * End this conversation's sandbox for good.
   *
   * The container is stopped and the object's storage cleared, which is what lets the
   * platform reclaim the Durable Object instead of keeping an empty namespace around.
   * Nothing reads from this object after the conversation is removed: a new message
   * would create a fresh sandbox anyway.
   *
   * Idempotent: `destroy()` stops nothing when the container is already gone, and
   * deleting empty storage is a no-op. Both container calls are promises in the
   * runtime, so they are awaited before `deleteAll()` — otherwise storage is cleared
   * while the container may still be running (or still being told how to idle out).
   *
   * This method also owns one guarantee the platform's `destroy()` does not give:
   * every command this object is still tracking is killed first. `destroy()` stops the
   * container, and a command that ignored the abort (or a child the container dropped
   * without reporting) would otherwise be left behind for the lifecycle of whatever is
   * still running. `killAll` is best effort and idempotent, so a second `dispose()` on
   * an empty set still returns.
   */
  async dispose(): Promise<void> {
    // Before the timeout, the destroy and the storage clear: a command still running
    // when the container goes away is the state this method exists to prevent.
    await this.killAll();
    // An unreachable container must not leave the conversation undeletable: a destroy
    // that throws because the container is already gone is the normal case after a
    // sleep, and the platform reaps it with the object. The R2 prefix is the part whose
    // loss is unrecoverable, and that failure does keep the purge intent (removal.ts).
    await this.inactivityTimeout;
    await this.destroy().catch((error: unknown) => {
      logAgentError('sandbox.destroy_failed', error);
    });
    // `cloudflare:workers` narrows `DurableObjectStorage` and omits `deleteAll`,
    // which the runtime does provide (workers-types: DurableObjectStorage.deleteAll).
    await (
      this.ctx.storage as unknown as { deleteAll(): Promise<void> }
    ).deleteAll();
  }
}

/** Collapse `.` and `..` without touching the filesystem. */
function normalize(path: string): string {
  const out: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return `/${out.join('/')}`;
}
