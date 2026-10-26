/**
 * Sandbox Durable Object — the container host for tool execution.
 *
 * Layer: Frameworks & Drivers.
 *
 * One object per user (`idFromName(userId)`), one container per object, one
 * workspace directory per session under `/workspace/<sessionId>` (M2 drawing:
 * 粒度 = 1 用户 1 个 Sandbox DO / 1 个容器).
 *
 * `@cloudflare/sandbox@1.0.3` deliberately ships no DO class: since 1.0 the
 * application owns the container (`this.ctx.container`) and the package only
 * provides `Files` / `S3Mount` / `DirectoryBackup` on top of it. So this class
 * starts and owns the container, and every RPC method is a thin, validated
 * wrapper — no tool logic lives in this layer.
 *
 * Invariants taken from the source-verified M2 drawing:
 * - `Files` does not sandbox paths, so this object pins `/workspace/<sid>` and
 *   rejects `..` / absolute escapes on every path argument.
 * - `container.exec` resolves as soon as the process starts and has no
 *   `timeout` option, so we build an `AbortController` per call.
 * - `setInactivityTimeout` is per instance and not inherited: set it after
 *   `start()` and again from the constructor.
 */

import { Files } from '@cloudflare/sandbox';
import { DurableObject } from 'cloudflare:workers';

import type { SandboxEnv } from './env';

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
/**
 * Runs a command with its own view of `/workspace`.
 *
 * The container is one per user, so `/workspace` holds every conversation's
 * directory. A model that prints `pwd`, sees `/workspace/241`, and then decides the
 * root is `/workspace` writes next to the session instead of inside it — the file
 * exists in the container but not where `read`/`write`/the preview route look, and
 * the model falls back to printing bytes. Mounting the session directory over
 * `/workspace` in a private namespace removes the wrong directory from view.
 *
 * Probe (dev, session 241): uid=0, unshare present, bind succeeds. The wrapper keeps a
 * plain fallback for an image where it does not: cd to the workspace and exec, which
 * is the previous behaviour.
 */
const WORKSPACE_VIEW_WRAPPER = [
  'view="$1"; shift',
  'if command -v unshare >/dev/null 2>&1; then',
  '  exec unshare -m --propagation private sh -c \'dir=$1; shift; mount --bind "$dir" /workspace && cd /workspace && exec "$@"\' sh "$view" "$@"',
  'fi',
  'cd "$view" && exec "$@"',
].join('\n');

const WORKSPACE_ROOT = '/workspace';

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Thrown for a path that leaves the session workspace. */
export class OutsideWorkspaceError extends Error {
  constructor(path: string) {
    super(`Path escapes the session workspace: ${path}`);
    this.name = 'OutsideWorkspaceError';
  }
}

export class Sandbox extends DurableObject<SandboxEnv> {
  constructor(ctx: DurableObjectState, env: SandboxEnv) {
    super(ctx, env);
    // A fresh instance starts with no container, but the object may have been
    // evicted while the container kept running: re-arm the timeout so the
    // instance we hand out is the instance that gets reclaimed.
    const container = this.ctx.container;
    if (container?.running)
      container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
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
      container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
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

  /** `<root>/<sessionId>`; the id may not itself contain a separator. */
  workspaceDir(sessionId: string): string {
    if (
      !sessionId ||
      sessionId.includes('/') ||
      sessionId.includes('\0') ||
      sessionId === '.' ||
      sessionId === '..'
    ) {
      throw new OutsideWorkspaceError(sessionId);
    }
    return `${WORKSPACE_ROOT}/${sessionId}`;
  }

  /**
   * Absolute path inside `<root>/<sessionId>`, or a throw.
   *
   * `Files` only rejects empty paths and NUL bytes, so the workspace boundary is
   * enforced here and nowhere else.
   */
  workspacePath(sessionId: string, path: string): string {
    const dir = this.workspaceDir(sessionId);
    if (path.includes('\0')) throw new OutsideWorkspaceError(path);

    // `bash` runs with the session directory mounted at `/workspace`, so the model
    // prints `/workspace/chart.png` while this guard speaks `/workspace/<sid>`.
    // Both spellings name the same file; the session's own prefix stays canonical.
    let target = path;
    if (target === WORKSPACE_ROOT || target.startsWith(`${WORKSPACE_ROOT}/`)) {
      const rest = target.slice(WORKSPACE_ROOT.length).replace(/^\//, '');
      if (rest === sessionId || rest.startsWith(`${sessionId}/`)) {
        target = rest ? `${WORKSPACE_ROOT}/${rest}` : dir;
      } else {
        target = rest ? `${dir}/${rest}` : dir;
      }
    }

    const absolute = target.startsWith('/')
      ? target
      : `${dir}/${target.replace(/^\.\//, '')}`;
    const normalized = normalize(absolute);
    if (normalized !== dir && !normalized.startsWith(`${dir}/`)) {
      throw new OutsideWorkspaceError(path);
    }
    return normalized;
  }

  /** Create the workspace if missing. */
  async ensureWorkspace(sessionId: string): Promise<string> {
    const dir = this.workspaceDir(sessionId);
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
   *   {"t":"end","code":<exit code>,"stderr":"<stderr>"}
   */
  async execStream(
    sessionId: string,
    argv: string[],
    opts: { timeoutMs?: number; env?: Record<string, string> } = {}
  ): Promise<ReadableStream<Uint8Array>> {
    const dir = await this.ensureWorkspace(sessionId);
    const container = this.requireContainer();

    const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const controller = new AbortController();
    const process = await container.exec(
      ['sh', '-c', WORKSPACE_VIEW_WRAPPER, 'sh', dir, ...argv],
      {
        cwd: dir,
        // A login shell (`bash -lc`) chdirs to $HOME, which put every file the agent
        // wrote with bash in /root — outside the workspace `read`/`write` are pinned
        // to, so the tools disagreed about where the work lived.
        env: { HOME: dir, ...opts.env },
        signal: controller.signal,
      }
    );

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let stderr = '';

    const frame = (value: unknown) =>
      encoder.encode(`${JSON.stringify(value)}\n`);

    return new ReadableStream<Uint8Array>({
      start: async (stream) => {
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const errReader = process.stderr?.getReader();
          const pumpStderr = (async () => {
            if (!errReader) return;
            for (;;) {
              const { done, value } = await errReader.read();
              if (done) break;
              stderr += decoder.decode(value, { stream: true });
            }
          })();

          const reader = process.stdout.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            stream.enqueue(
              frame({ t: 'out', d: decoder.decode(value, { stream: true }) })
            );
          }
          await pumpStderr;

          // `output()` is the only source of an exit code here. If consuming the
          // streams already released it, treat a clean end as success rather than
          // failing a command that produced correct output.
          let exitCode = 0;
          try {
            const result = await process.output();
            exitCode = result.exitCode;
            if (!stderr && result.stderr?.length) {
              stderr = decoder.decode(result.stderr);
            }
          } catch {
            exitCode = 0;
          }
          stream.enqueue(frame({ t: 'end', code: exitCode, stderr }));
          stream.close();
        } catch (error) {
          const timedOut = controller.signal.aborted;
          if (timedOut) {
            try {
              process.kill();
            } catch {
              // Already gone.
            }
          }
          stream.enqueue(
            frame({
              t: 'end',
              code: timedOut ? 124 : 1,
              stderr: timedOut
                ? `Command timed out after ${timeoutMs}ms`
                : error instanceof Error
                  ? error.message
                  : String(error),
            })
          );
          stream.close();
        } finally {
          clearTimeout(timer);
        }
      },
      cancel: () => {
        try {
          process.kill();
        } catch {
          // Already gone.
        }
      },
    });
  }

  async exec(
    sessionId: string,
    argv: string[],
    opts: { timeoutMs?: number; env?: Record<string, string> } = {}
  ): Promise<ExecResult> {
    const dir = await this.ensureWorkspace(sessionId);
    const container = this.requireContainer();

    const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let process: ExecProcess | undefined;
    try {
      process = await container.exec(
        ['sh', '-c', WORKSPACE_VIEW_WRAPPER, 'sh', dir, ...argv],
        {
          cwd: dir,
          env: { HOME: dir, ...opts.env },
          signal: controller.signal,
        }
      );
      const { exitCode, stdout, stderr } = await process.output();
      return {
        exitCode,
        stdout: new TextDecoder().decode(stdout),
        stderr: new TextDecoder().decode(stderr),
      };
    } catch (error) {
      if (controller.signal.aborted) {
        // The abort alone does not necessarily stop the child; kill it too.
        try {
          process?.kill();
        } catch {
          // Already gone.
        }
        return {
          exitCode: 124,
          stdout: '',
          stderr: `Command timed out after ${timeoutMs}ms`,
        };
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Read a file. Upstream answers with a plain `Response`: no ranges, no headers. */
  async readFile(
    sessionId: string,
    path: string
  ): Promise<{ body: Uint8Array; size: number }> {
    const response = await this.files().readFile(
      this.workspacePath(sessionId, path)
    );
    const body = new Uint8Array(await response.arrayBuffer());
    return { body, size: body.byteLength };
  }

  async writeFile(
    sessionId: string,
    path: string,
    content: string | Uint8Array
  ): Promise<void> {
    await this.files().writeFile(this.workspacePath(sessionId, path), content);
  }

  async stat(
    sessionId: string,
    path: string
  ): Promise<{ type: string; size: number }> {
    const info = await this.files().stat(this.workspacePath(sessionId, path));
    return { type: String(info.type), size: Number(info.size) };
  }

  async readDirectory(
    sessionId: string,
    path: string
  ): Promise<Array<{ name: string; type: string }>> {
    const entries = await this.files().readDirectory(
      this.workspacePath(sessionId, path)
    );
    return entries.map((entry) => ({
      name: entry.name,
      type: String(entry.type),
    }));
  }

  async mkdir(sessionId: string, path: string): Promise<void> {
    await this.files().mkdir(this.workspacePath(sessionId, path), {
      recursive: true,
    });
  }

  /**
   * Delete one conversation's workspace tree.
   *
   * Removing a conversation keeps its transcript (pi-durable has no delete) but the
   * files are the part a user means when they say "remove": they are not referenced
   * by anything the transcript needs, and leaving them contradicts the copy.
   *
   * Refuses anything that is not a session directory — this deletes a tree.
   */
  async removeWorkspace(sessionId: string): Promise<void> {
    const dir = this.workspaceDir(sessionId);
    if (!dir.startsWith(`${WORKSPACE_ROOT}/`) || dir === WORKSPACE_ROOT) {
      throw new Error(`Refusing to delete ${dir}: not a session workspace`);
    }
    // `remove` takes `recursive` for a tree (index.d.mts: "Directories are rejected
    // unless `recursive` is set") and `force` for a workspace that never existed.
    // No shell involved: the SDK does the walk, symlinks are not followed.
    await this.files().remove(dir, { recursive: true, force: true });
  }

  async remove(sessionId: string, path: string): Promise<void> {
    await this.files().remove(this.workspacePath(sessionId, path), {
      recursive: true,
    });
  }

  /**
   * Rename inside one directory tree. Cross-filesystem moves fail with EXDEV
   * upstream, so callers that edit a file must stage a sibling temp file first.
   */
  async rename(sessionId: string, from: string, to: string): Promise<void> {
    await this.files().rename(
      this.workspacePath(sessionId, from),
      this.workspacePath(sessionId, to)
    );
  }

  /** Stop the container; the next call restarts it from the image. */
  async destroy(): Promise<void> {
    if (this.ctx.container?.running) this.ctx.container.destroy();
  }

  /**
   * Diagnostic: time one command and report the lifecycle state around it.
   *
   * Kept on the object (not in the route) because only the object can see
   * `ctx.container.running`; measuring here also excludes Worker↔DO RPC from
   * the number. The route adds its own end-to-end timing around this call.
   */
  async probe(
    sessionId: string,
    opts: { stop?: boolean; file?: 'write' | 'read' } = {}
  ): Promise<SandboxProbeResult> {
    if (opts.stop) {
      // `destroy()` is async on the platform type: await it, then let the
      // runtime finish tearing the instance down so the next exec really starts
      // from the image instead of racing a half-stopped instance.
      await this.ctx.container?.destroy();
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const runningAtStart = Boolean(this.ctx.container?.running);
    const argv =
      opts.file === 'write'
        ? ['sh', '-c', 'echo persisted > /workspace/persist.txt']
        : opts.file === 'read'
          ? ['sh', '-c', 'cat /workspace/persist.txt']
          : ['sh', '-c', 'echo ok'];
    const started = performance.now();
    let result: ExecResult;
    try {
      result = await this.exec(sessionId, argv);
    } catch (error) {
      result = {
        exitCode: -1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      ms: performance.now() - started,
      ok: result.exitCode === 0,
      runningAtStart,
      runningAfter: Boolean(this.ctx.container?.running),
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }
}

/** What `Sandbox.probe` reports: one command's timing and the container state. */
export interface SandboxProbeResult {
  /** Entering `exec` to its complete result, in milliseconds. */
  ms: number;
  ok: boolean;
  runningAtStart: boolean;
  runningAfter: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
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
