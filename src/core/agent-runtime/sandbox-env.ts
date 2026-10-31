/**
 * pi's `ExecutionEnv` over a Sandbox Durable Object.
 *
 * Layer: Frameworks & Drivers.
 *
 * This is the tool-execution boundary pi already defines for us — `ExecutionEnv`
 * is `FileSystem & Shell`, and `HarnessOptions.env` is where it is injected.
 * Implementing it (instead of inventing a `ToolRuntime` port) means pi's own
 * `CodingTools` — read / write / edit / bash — run unchanged against the
 * container.
 *
 * Every method is an RPC to the Sandbox object, which owns the container;
 * `AgentSession` never touches `ctx.container` itself. Each call returns pi's
 * `Result<T, FileError>` rather than throwing, because that is the contract the
 * tools consume.
 *
 * Two realities of the host shape this file (M2 drawing, 已实测):
 * - `Files` has no Range read, so positional reads read the whole file and slice.
 * - There is no filesystem watcher, no temp-file handle API, and no directory
 *   reader, so those members report `not_supported` instead of pretending.
 */

import {
  err,
  FileError,
  ok,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type FileInfo,
  type FileKind,
  type FileWatcher,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
  type WatchChange,
  type WatchTarget,
} from '@earendil-works/pi-durable/env';

import { looksBinary } from './binary-sniff';
import type { ExecResult, ExecStatus } from './sandbox';

/** The part of chord's `Context` this adapter reads; the rest stays opaque. */
type Context = { readonly abortSignal?: AbortSignal };

/** What `Sandbox` exposes over RPC; kept narrow on purpose. */
export interface SandboxStub {
  ensureWorkspace(sessionId: string): Promise<string>;
  workspaceDir(sessionId: string): string;
  exec(
    sessionId: string,
    argv: string[],
    opts?: {
      timeoutMs?: number;
      env?: Record<string, string>;
      commandId?: string;
    }
  ): Promise<ExecResult>;
  /** Kill the commands this session still has running; returns how many. */
  killAll(sessionId: string): Promise<number>;
  /**
   * Stop one command by the id it was started with.
   *
   * String in, boolean out: an `AbortSignal` cannot cross Durable Object RPC without
   * an experimental workerd flag, so cancellation is addressed by id instead.
   */
  killCommand(commandId: string): Promise<boolean>;
  /**
   * Same command, streamed as newline-delimited JSON frames:
   * `{"t":"out"}` / `{"t":"err"}` per stdout / stderr chunk, then
   * `{"t":"end","code":N,"status":"ok|failed|timeout|cancelled"}`.
   */
  execStream(
    sessionId: string,
    argv: string[],
    opts?: {
      timeoutMs?: number;
      env?: Record<string, string>;
      commandId?: string;
    }
  ): Promise<ReadableStream<Uint8Array>>;
  readFile(
    sessionId: string,
    path: string
  ): Promise<{ body: Uint8Array; size: number }>;
  writeFile(
    sessionId: string,
    path: string,
    content: string | Uint8Array
  ): Promise<void>;
  stat(
    sessionId: string,
    path: string
  ): Promise<{ type: string; size: number }>;
  readDirectory(
    sessionId: string,
    path: string
  ): Promise<Array<{ name: string; type: string }>>;
  mkdir(sessionId: string, path: string): Promise<void>;
  remove(sessionId: string, path: string): Promise<void>;
  destroy(): Promise<void>;
  dispose(): Promise<void>;
  syncUp(sessionId: string): Promise<{
    files: number;
    bytes: number;
    skipped: string[];
    reason?: string;
  }>;
  workspaceBytes(sessionId: string): Promise<number>;
  syncDown(sessionId: string): Promise<{ files: number; bytes: number }>;
  removeBackup(sessionId: string): Promise<void>;
  rename(sessionId: string, from: string, to: string): Promise<void>;
}

export class ContainerExecutionEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;

  constructor(
    private readonly sandbox: SandboxStub,
    private readonly sessionId: string,
    id: string
  ) {
    this.id = id;
    // One container serves one conversation: its workspace root is the workspace.
    this.cwd = '/workspace';
  }

  // ── Paths (pure, no RPC) ─────────────────────────────────────────────────

  async absolutePath(
    path: string,
    _context: Context
  ): Promise<Result<string, FileError>> {
    return ok(this.resolve(path));
  }

  async joinPath(
    parts: string[],
    _context: Context
  ): Promise<Result<string, FileError>> {
    return ok(normalize(parts.join('/')));
  }

  private resolve(path: string): string {
    return normalize(path.startsWith('/') ? path : `${this.cwd}/${path}`);
  }

  // ── Reads ────────────────────────────────────────────────────────────────

  async readTextFile(
    path: string,
    _context: Context
  ): Promise<Result<string, FileError>> {
    const read = await this.readBytes(path);
    if (!read.ok) return read;
    // `read` is the tool a model uses to look at a file; handing it a PNG decoded
    // as text gives it a screenful of U+FFFD and no way to tell what happened.
    // Refusing names the file and the size instead. `read_image` and the workspace
    // download are the paths that carry bytes.
    if (looksBinary(read.value)) {
      return err(
        new FileError(
          'invalid',
          `${path}: binary file (${read.value.byteLength} bytes) — read_image for an image, otherwise download it from the workspace panel`,
          path
        )
      );
    }
    return ok(new TextDecoder().decode(read.value));
  }

  async readBinaryFile(
    path: string,
    _context: Context
  ): Promise<Result<Uint8Array, FileError>> {
    return this.readBytes(path);
  }

  async readTextLines(
    path: string,
    options: { maxLines?: number } | undefined,
    context: Context
  ): Promise<Result<string[], FileError>> {
    const read = await this.readTextFile(path, context);
    if (!read.ok) return read;
    const lines = read.value.split('\n');
    // A trailing newline yields one empty final element that is not a line.
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return ok(options?.maxLines ? lines.slice(0, options.maxLines) : lines);
  }

  async openTextLineReader(
    path: string,
    context: Context
  ): Promise<Result<TextLineReader, FileError>> {
    const read = await this.readTextLines(path, undefined, context);
    if (!read.ok) return read;
    const lines = read.value;
    let index = 0;
    return ok({
      next: async () => {
        if (index >= lines.length) return ok(undefined);
        const line = lines[index++];
        return ok({ text: line, number: index });
      },
      close: async () => {},
    } as unknown as TextLineReader);
  }

  /**
   * Positional reads over a whole-file fetch: the container host has no Range
   * support, so `read()` slices what `readFile` already returned.
   *
   * `scanLines` is not optional decoration — pi's read tool derives every byte
   * range it later reads from it (selection start and end, first-line length,
   * total line count). A made-up shape makes the tool compute garbage offsets
   * and fail with an unrelated-looking error.
   */
  async openBinaryReader(
    path: string,
    _options: { noFollow?: boolean } | undefined,
    context: Context
  ): Promise<Result<BinaryReader, FileError>> {
    const info = await this.fileInfo(path, context);
    if (!info.ok) return info;

    const load = async (): Promise<Result<Uint8Array, FileError>> =>
      this.readBytes(path);

    return ok({
      info: async () => info,
      read: async (position: number, length: number) => {
        const loaded = await load();
        if (!loaded.ok) return loaded;
        const from = Math.max(0, Math.trunc(position) || 0);
        const to = Math.max(from, from + Math.max(0, Math.trunc(length) || 0));
        return ok(loaded.value.slice(from, to));
      },
      scanLines: async (options: { startLine: number; endLine?: number }) => {
        const loaded = await load();
        if (!loaded.ok) return loaded;
        // This is where `read` actually goes: pi sniffs the header for an image, and
        // for anything else it scans lines here and then decodes them as text. A PDF
        // or a zip is not an image, so without this it arrives as U+FFFD — the exact
        // outcome the check in `readTextFile` was written for, on a path `read` never
        // takes.
        if (looksBinary(loaded.value)) {
          return err(
            new FileError(
              'invalid',
              `${path}: binary file (${loaded.value.byteLength} bytes) — read_image for an image, otherwise download it from the workspace panel`,
              path
            )
          );
        }
        return ok(scanLines(loaded.value, options));
      },
      close: async () => {},
    } as unknown as BinaryReader);
  }

  private async readBytes(
    path: string
  ): Promise<Result<Uint8Array, FileError>> {
    try {
      const { body } = await this.sandbox.readFile(
        this.sessionId,
        this.resolve(path)
      );
      return ok(body);
    } catch (error) {
      return err(toFileError(error, path));
    }
  }

  // ── Mutations ────────────────────────────────────────────────────────────

  async writeFile(
    path: string,
    content: string | Uint8Array,
    _context: Context
  ): Promise<Result<void, FileError>> {
    const target = this.resolve(path);
    try {
      // `writeFile` requires the parent to exist; create it first so the tool
      // contract ("write this path") holds for new directories too.
      const parent = target.slice(0, target.lastIndexOf('/')) || '/';
      await this.sandbox.mkdir(this.sessionId, parent).catch(() => {});
      await this.sandbox.writeFile(this.sessionId, target, content);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, path));
    }
  }

  async appendFile(
    path: string,
    content: string | Uint8Array,
    context: Context
  ): Promise<Result<void, FileError>> {
    const existing = await this.readTextFile(path, context);
    const current = existing.ok ? existing.value : '';
    const addition =
      typeof content === 'string' ? content : new TextDecoder().decode(content);
    return this.writeFile(path, current + addition, context);
  }

  async truncateFile(
    path: string,
    size: number,
    context: Context
  ): Promise<Result<void, FileError>> {
    const read = await this.readBytes(path);
    if (!read.ok) return read;
    return this.writeFile(path, read.value.slice(0, size), context);
  }

  /** Nothing to flush: writes are not buffered on this side. */
  async flushFile(
    _path: string,
    _context: Context
  ): Promise<Result<void, FileError>> {
    return ok(undefined);
  }

  async renameFile(
    sourcePath: string,
    destinationPath: string,
    _context: Context
  ): Promise<Result<void, FileError>> {
    try {
      await this.sandbox.rename(
        this.sessionId,
        this.resolve(sourcePath),
        this.resolve(destinationPath)
      );
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, sourcePath));
    }
  }

  async remove(
    path: string,
    _options: { recursive?: boolean; force?: boolean } | undefined,
    _context: Context
  ): Promise<Result<void, FileError>> {
    try {
      await this.sandbox.remove(this.sessionId, this.resolve(path));
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, path));
    }
  }

  async createDir(
    path: string,
    _options: { recursive?: boolean } | undefined,
    _context: Context
  ): Promise<Result<void, FileError>> {
    try {
      await this.sandbox.mkdir(this.sessionId, this.resolve(path));
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, path));
    }
  }

  // ── Metadata ─────────────────────────────────────────────────────────────

  async fileInfo(
    path: string,
    _context: Context
  ): Promise<Result<FileInfo, FileError>> {
    const target = this.resolve(path);
    try {
      const info = await this.sandbox.stat(this.sessionId, target);
      return ok({
        name: target.slice(target.lastIndexOf('/') + 1),
        path: target,
        kind: toFileKind(info.type),
        size: Number(info.size),
        mtimeMs: 0,
      });
    } catch (error) {
      return err(toFileError(error, path));
    }
  }

  async listDir(
    path: string,
    _context: Context
  ): Promise<Result<FileInfo[], FileError>> {
    const target = this.resolve(path);
    try {
      const entries = await this.sandbox.readDirectory(this.sessionId, target);
      return ok(
        entries.map((entry) => ({
          name: entry.name,
          path: `${target}/${entry.name}`,
          kind: toFileKind(entry.type),
          size: 0,
          mtimeMs: 0,
        }))
      );
    } catch (error) {
      return err(toFileError(error, path));
    }
  }

  async exists(
    path: string,
    context: Context
  ): Promise<Result<boolean, FileError>> {
    const info = await this.fileInfo(path, context);
    if (info.ok) return ok(true);
    return info.error.code === 'not_found' ? ok(false) : info;
  }

  /** A container has one root and no symlinked namespaces worth resolving. */
  async canonicalPath(
    path: string,
    _context: Context
  ): Promise<Result<string, FileError>> {
    return ok(this.resolve(path));
  }

  // ── Shell ────────────────────────────────────────────────────────────────

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context
  ): Promise<
    Result<
      ShellExecResult,
      import('@earendil-works/pi-durable/env').ExecutionError
    >
  > {
    const { err: execErr, ExecutionError } =
      await import('@earendil-works/pi-durable/env');
    const argv =
      typeof command === 'string' ? ['bash', '-lc', command] : [...command];
    // pi's `ShellExecOptions.timeout` is in seconds (its node environment multiplies
    // by 1000); the Sandbox's `timeoutMs` is milliseconds. Passing the number
    // straight through made a 10 second request die after 10ms.
    const timeoutMs =
      options?.timeout === undefined ? undefined : options.timeout * 1000;

    // One command, one id. The Sandbox tracks it, and a stop is an RPC by id because
    // an AbortSignal cannot cross Durable Object RPC. The stop can reach the Sandbox
    // before the start does; the object remembers it and applies it on registration.
    const commandId = crypto.randomUUID();
    const signal = context.abortSignal;
    const stop = () => {
      // Fire and forget: the run is already cancelled, and `cleanup` is the belt at
      // teardown if this never lands.
      void this.sandbox.killCommand(commandId).catch(() => false);
    };
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }

    try {
      // Stream when the host asked for progress: pi turns each `onOutput` call
      // into a `tool_execution_update` event, which is what lets a long command
      // show output while it runs instead of looking like a hang.
      if (options?.onOutput) {
        const frames = await this.sandbox.execStream(this.sessionId, argv, {
          timeoutMs,
          env: options?.env,
          commandId,
        });
        const reader = frames.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let exitCode = 1;
        let status: ExecStatus = 'failed';
        let ended = false;
        // `end.stderr` repeats everything already sent as `err` frames; keeping this
        // flag is what stops the card from showing stderr twice.
        let sawStderr = false;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let cut = buffer.indexOf('\n');
          while (cut >= 0) {
            const line = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 1);
            cut = buffer.indexOf('\n');
            if (!line.trim()) continue;
            const frame = JSON.parse(line) as
              | { t: 'out' | 'err'; d: string }
              | {
                  t: 'end';
                  code: number;
                  status?: ExecStatus;
                  stderr?: string;
                  message?: string;
                };
            if (frame.t === 'out' && frame.d) {
              options.onOutput(
                frame.d,
                undefined as never,
                {
                  stream: 'stdout',
                  bytes: frame.d.length,
                } as never
              );
            } else if (frame.t === 'err' && frame.d) {
              sawStderr = true;
              options.onOutput(
                frame.d,
                undefined as never,
                {
                  stream: 'stderr',
                  bytes: frame.d.length,
                } as never
              );
            } else if (frame.t === 'end') {
              ended = true;
              exitCode = frame.code;
              status = frame.status ?? (frame.code === 0 ? 'ok' : 'failed');
              const terminalStderr = frame.stderr ?? '';
              if (terminalStderr && !sawStderr) {
                options.onOutput(
                  terminalStderr,
                  undefined as never,
                  {
                    stream: 'stderr',
                    bytes: terminalStderr.length,
                  } as never
                );
              }
              // The synthetic reason (timeout / cancellation / transport error) is
              // not part of what the child wrote, so it is delivered separately
              // unless `stderr` above already carried it.
              const reasonAlreadyShown =
                !sawStderr &&
                terminalStderr !== '' &&
                frame.message !== undefined &&
                terminalStderr.includes(frame.message);
              if (frame.message && !reasonAlreadyShown) {
                options.onOutput(
                  frame.message,
                  undefined as never,
                  {
                    stream: 'stderr',
                    bytes: frame.message.length,
                  } as never
                );
              }
            }
          }
        }
        if (!ended) status = 'failed';
        if (status === 'cancelled') {
          return execErr(new ExecutionError('aborted', 'Command cancelled'));
        }
        if (status === 'timeout') {
          return execErr(
            new ExecutionError(
              'timeout',
              `Command timed out after ${options?.timeout ?? 30}s`
            )
          );
        }
        return ok({ exitCode });
      }

      const result = await this.sandbox.exec(this.sessionId, argv, {
        timeoutMs,
        env: options?.env,
        commandId,
      });
      // A cancelled command and a timed-out one both lack an exit status of their
      // own; pi has distinct error codes for them. A non-zero exit stays a result:
      // pi's bash tool marks the call failed and keeps the output.
      if (result.status === 'cancelled') {
        return execErr(
          new ExecutionError('aborted', result.stderr || 'Command cancelled')
        );
      }
      if (result.status === 'timeout') {
        return execErr(
          new ExecutionError(
            'timeout',
            result.stderr ||
              `Command timed out after ${options?.timeout ?? 30}s`
          )
        );
      }
      return ok({ exitCode: result.exitCode });
    } catch (error) {
      return execErr(
        new ExecutionError(
          'unknown',
          error instanceof Error ? error.message : String(error)
        )
      );
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  /**
   * Kill what this environment still has running, at teardown.
   *
   * A stopped request no longer waits for this: `exec` subscribes to
   * `context.abortSignal` and sends `killCommand` for its own command id. This is the
   * belt at the end of a run.
   */
  async cleanup(_context: Context): Promise<void> {
    await this.sandbox.killAll(this.sessionId).catch(() => 0);
  }

  // ── Not supported on this host ───────────────────────────────────────────

  async watch(
    _targets: readonly WatchTarget[],
    _onChange: (change: WatchChange) => void,
    _context: Context
  ): Promise<Result<FileWatcher, FileError>> {
    return err(unsupported());
  }

  async openDirReader(
    _path: string,
    _context: Context
  ): Promise<Result<DirReader, FileError>> {
    return err(unsupported());
  }

  async createTempDir(
    _prefix: string | undefined,
    _context: Context
  ): Promise<Result<string, FileError>> {
    return err(unsupported());
  }

  async createTempFile(
    _options: unknown,
    _context: Context
  ): Promise<Result<string, FileError>> {
    return err(unsupported());
  }
}

function unsupported(): FileError {
  return new FileError(
    'not_supported',
    'The sandbox host does not provide this'
  );
}

function toFileKind(type: string): FileKind {
  if (type === 'directory' || type === 'dir') return 'directory';
  if (type === 'symlink' || type === 'link') return 'symlink';
  return 'file';
}

/** Map container errors onto pi's `FileError` codes the tools branch on. */
function toFileError(error: unknown, path: string): FileError {
  const message = error instanceof Error ? error.message : String(error);
  const code = /ENOENT|not found|no such file/i.test(message)
    ? 'not_found'
    : /EACCES|permission/i.test(message)
      ? 'permission_denied'
      : /EISDIR|is a directory/i.test(message)
        ? 'is_directory'
        : /ENOTDIR|not a directory/i.test(message)
          ? 'not_directory'
          : 'unknown';
  return new FileError(code, `${path}: ${message}`);
}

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

/**
 * Locate a line selection in a byte buffer using pi's own conventions:
 * `startLine`/`endLine` are 0-based and the selection is `[startLine, endLine)`,
 * `newlines` counts the whole file, and `end` excludes the newline that
 * terminates the last selected line.
 */
function scanLines(
  buffer: Uint8Array,
  options: { startLine: number; endLine?: number }
): {
  newlines: number;
  start: number;
  end: number;
  firstLineEnd: number;
  lastLineStart: number;
  selectedBytes: number;
  firstLineBytes: number;
} {
  const starts: number[] = [0];
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0x0a) starts.push(index + 1);
  }
  const newlines = starts.length - 1;
  const totalLines = newlines + 1;

  const startLine = Math.max(0, Math.trunc(options.startLine) || 0);
  const requestedEnd =
    options.endLine === undefined
      ? totalLines
      : Math.max(startLine, Math.trunc(options.endLine) || 0);
  const endLine = Math.min(requestedEnd, totalLines);

  const lineStart = (line: number) =>
    line >= totalLines ? buffer.length : starts[line];
  const lineEnd = (line: number) =>
    line >= newlines ? buffer.length : starts[line + 1] - 1;

  const start = lineStart(startLine);
  const lastSelected = Math.max(startLine, endLine - 1);
  const lastLineStart = lineStart(lastSelected);
  const end = endLine <= startLine ? start : lineEnd(lastSelected);
  const firstLineEnd = lineEnd(startLine);

  return {
    newlines,
    start,
    end,
    firstLineEnd,
    lastLineStart,
    selectedBytes: Math.max(0, end - start),
    firstLineBytes: Math.max(0, firstLineEnd - start),
  };
}
