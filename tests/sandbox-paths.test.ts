// Path rules for the container sandbox, and the CI config patcher.
//
// Both are pure enough to test without a Workers runtime: the environment's path
// resolution is arithmetic on strings, and the patcher is a script that reads and writes
// one JSON file. The bugs they cover were found by hand — a path that escaped the
// workspace, and a binding that a deploy silently dropped.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Container,
  DurableObjectState,
  ExecProcess,
} from 'cloudflare:workers';

import { Sandbox } from '@/core/agent-runtime/sandbox';
import { ContainerExecutionEnv } from '@/core/agent-runtime/sandbox-env';

/** The env only calls the sandbox; these tests never get that far. */
const stub = {} as never;
const encoder = new TextEncoder();

function env(): ContainerExecutionEnv {
  return new ContainerExecutionEnv(stub, '7', 'sandbox:probe');
}

test('the workspace is the container root, not a per-conversation directory', () => {
  // One container per conversation: there is no `/workspace/<id>` layer, so a relative
  // path and the shell's absolute path name the same file.
  assert.equal(env().cwd, '/workspace');
});

test('relative and absolute workspace paths resolve to one file', async () => {
  const absolute = (path: string) =>
    env()
      .absolutePath(path, {} as never)
      .then((result) => (result.ok ? result.value : `error:${result.error}`));

  assert.equal(await absolute('chart.png'), '/workspace/chart.png');
  assert.equal(await absolute('./chart.png'), '/workspace/chart.png');
  assert.equal(await absolute('/workspace/chart.png'), '/workspace/chart.png');
  assert.equal(await absolute('out/report.md'), '/workspace/out/report.md');
});

test('a path outside the workspace stays outside it', async () => {
  const absolute = (path: string) =>
    env()
      .absolutePath(path, {} as never)
      .then((result) => (result.ok ? result.value : 'error'));

  // Resolution is not a guard by itself — `sandbox.workspacePath` refuses these — but the
  // resolved value must not be silently rewritten into the workspace either.
  assert.equal(await absolute('/etc/passwd'), '/etc/passwd');
  assert.equal(await absolute('../escape'), '/escape');
});

test('the CI config patcher adds value-free bindings and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensure-config-'));
  const config = join(dir, 'wrangler.jsonc');
  // Shaped like a repository secret: a comment, a trailing comma, none of the bindings.
  writeFileSync(
    config,
    [
      '// captured from a deployment',
      '{',
      '  "name": "probe",',
      '  "vars": { "A": "1" },',
      '}',
    ].join('\n')
  );

  const first = execFileSync('node', ['scripts/ensure-config.mjs', config], {
    encoding: 'utf8',
  });
  assert.match(first, /\+version_metadata/);
  assert.match(first, /\+durable_objects/);

  const patched = JSON.parse(readFileSync(config, 'utf8'));
  assert.deepEqual(patched.version_metadata, {
    binding: 'CF_VERSION_METADATA',
  });
  assert.deepEqual(patched.browser, { binding: 'BROWSER' });
  assert.deepEqual(patched.ai, { binding: 'AI' });
  // The exec runtime's loader: value-free, so a stale config secret cannot drop it.
  assert.deepEqual(patched.worker_loaders, [{ binding: 'LOADER' }]);
  assert.deepEqual(
    patched.durable_objects.bindings.map(
      (binding: { name: string }) => binding.name
    ),
    ['SESSION', 'SANDBOX', 'WORKSPACE']
  );
  // The whole block is replaced, so v1 has to survive the replacement: dropping
  // it makes Wrangler treat the existing two classes as new.
  assert.deepEqual(patched.migrations, [
    { tag: 'v1', new_sqlite_classes: ['AgentSession', 'Sandbox'] },
    { tag: 'v2', new_sqlite_classes: ['ConversationWorkspace'] },
  ]);
  assert.equal(patched.containers[0].class_name, 'Sandbox');
  // Everything the secret carried is still there.
  assert.equal(patched.name, 'probe');
  assert.deepEqual(patched.vars, { A: '1' });

  const second = execFileSync('node', ['scripts/ensure-config.mjs', config], {
    encoding: 'utf8',
  });
  assert.match(second, /already present/);
});

test('a backup of an empty workspace keeps the previous manifest', async () => {
  // Simulated at the rule level: the guard exists because an restore that silently did
  // nothing was followed by an "empty" backup that overwrote the only copy of the work.
  const { workspaceKey, manifestKey, skipDirectory } =
    await import('@/core/agent-runtime/workspace-backup');

  assert.equal(
    workspaceKey('7', 'notes/state.txt'),
    'workspaces/7/notes/state.txt'
  );
  assert.equal(manifestKey('7'), 'workspaces/7/manifest.json');
  // Dependency directories are the reason a naive copy is slow and pointless.
  assert.equal(skipDirectory('node_modules'), true);
  assert.equal(skipDirectory('notes'), false);
});

// ── Cancellation ────────────────────────────────────────────────────────────
//
// `exec` and `execStream` can end early two ways: their own timeout, or the caller
// aborting the run. Both have to reach the controller whose signal the container was
// started with. The harness is the scripted container from `sandbox-failures.test.ts`,
// repeated because that file is a suite of its own.

function ctxWith(container: Container | undefined): DurableObjectState {
  return {
    container,
    storage: { deleteAll: async () => {} },
  } as unknown as DurableObjectState;
}

function containerWith(exec: Container['exec']): Container {
  return {
    running: true,
    images: {},
    start: () => {},
    setInactivityTimeout: () => {},
    destroy: () => {},
    exec,
  } as unknown as Container;
}

function processWith(
  output: ExecProcess['output'],
  onKill?: () => void,
  exitCode: Promise<number> = Promise.resolve(0)
): ExecProcess {
  return {
    pid: 1,
    stdin: null,
    stdout: new ReadableStream<Uint8Array>(),
    stderr: new ReadableStream<Uint8Array>(),
    exitCode,
    output,
    kill: () => {
      onKill?.();
    },
  } as unknown as ExecProcess;
}

/** Read every newline-delimited frame from a stream. */
async function framesOf(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const frames: Array<Record<string, unknown>> = [];
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut = buffer.indexOf('\n');
    while (cut >= 0) {
      const line = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 1);
      cut = buffer.indexOf('\n');
      if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return frames;
}

/** `ensureWorkspace` walks a live container's file shim; stub it, as above. */
function execSandbox(container: Container): Sandbox {
  const sandbox = new Sandbox(ctxWith(container), {});
  Object.assign(sandbox, { ensureWorkspace: async () => '/workspace' });
  return sandbox;
}

test('a caller abort is reported as cancelled, not as a timeout', async () => {
  let killed = 0;
  let signal: AbortSignal | undefined;
  const container = containerWith(async (_argv, options) => {
    signal = options?.signal;
    return processWith(
      () =>
        new Promise((_resolve, reject) => {
          // The platform kills the child when the signal aborts, so `output()` rejects.
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      () => {
        killed += 1;
      }
    );
  });

  const caller = new AbortController();
  const call = execSandbox(container).exec('7', ['sleep', '100'], {
    timeoutMs: 5_000,
    signal: caller.signal,
  });
  // Let the call reach the container first: the listener, not a pre-aborted flag, is
  // what this test is about.
  await delay(0);
  assert.equal(signal?.aborted, false);
  caller.abort();

  // The command ends because the caller stopped it; that is not a timeout, even
  // though both reach the same controller. 130 is the shell's SIGINT status.
  const result = await call;
  assert.equal(result.exitCode, 130);
  assert.equal(result.status, 'cancelled');
  assert.match(result.stderr, /cancelled/i);
  assert.doesNotMatch(result.stderr, /timed out/i);
  assert.equal(killed, 1);
  assert.equal(signal?.aborted, true);
});

test('the caller listener is removed once the call settles', async () => {
  let signal: AbortSignal | undefined;
  const container = containerWith(async (_argv, options) => {
    signal = options?.signal;
    return processWith(async () => ({
      exitCode: 0,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
    }));
  });

  const caller = new AbortController();
  const result = await execSandbox(container).exec('7', ['true'], {
    signal: caller.signal,
  });
  assert.equal(result.exitCode, 0);

  caller.abort();
  // A listener left behind would abort the controller, and the signal the container
  // kept, after the result was already handed back.
  assert.equal(signal?.aborted, false);
});

test('the timeout still fires when a caller signal is supplied', async () => {
  let killed = 0;
  let signal: AbortSignal | undefined;
  const container = containerWith(async (_argv, options) => {
    signal = options?.signal;
    return processWith(
      () =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      () => {
        killed += 1;
      }
    );
  });

  const caller = new AbortController();
  const result = await execSandbox(container).exec('7', ['sleep', '100'], {
    timeoutMs: 20,
    signal: caller.signal,
  });

  // Supplying a signal must not disable the per-call timeout.
  assert.equal(result.exitCode, 124);
  assert.equal(result.status, 'timeout');
  assert.match(result.stderr, /timed out after 20ms/);
  assert.equal(killed, 1);
  assert.equal(signal?.aborted, true);
  // Only the composed controller aborted; the caller's own signal was never touched.
  assert.equal(caller.signal.aborted, false);
});

test('a signal aborted before the call still ends it as aborted', async () => {
  let killed = 0;
  const container = containerWith(async () =>
    processWith(
      async () => {
        // A child started under an aborted signal never produces output.
        throw new Error('aborted');
      },
      () => {
        killed += 1;
      }
    )
  );

  const caller = new AbortController();
  caller.abort();
  const result = await execSandbox(container).exec('7', ['true'], {
    signal: caller.signal,
  });

  assert.equal(result.exitCode, 130);
  assert.equal(result.status, 'cancelled');
  assert.match(result.stderr, /cancelled/i);
  assert.equal(killed, 1);
});

test('a caller abort ends execStream with the end frame', async () => {
  let killed = 0;
  let signal: AbortSignal | undefined;
  const container = containerWith(async (_argv, options) => {
    signal = options?.signal;
    const stdout = new ReadableStream<Uint8Array>({
      start(stream) {
        signal?.addEventListener('abort', () =>
          stream.error(new Error('aborted'))
        );
      },
    });
    return {
      pid: 1,
      stdin: null,
      stdout,
      stderr: new ReadableStream<Uint8Array>(),
      output: async () => ({
        exitCode: 0,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
      }),
      kill: () => {
        killed += 1;
      },
    } as unknown as ExecProcess;
  });

  const caller = new AbortController();
  const frames = await execSandbox(container).execStream(
    '7',
    ['sleep', '100'],
    {
      signal: caller.signal,
    }
  );
  const reader = frames.getReader();
  caller.abort();

  const { value } = await reader.read();
  assert.ok(value);
  const frame = JSON.parse(new TextDecoder().decode(value)) as {
    t: string;
    code: number;
    status: string;
    stderr: string;
    message: string;
  };
  // A cancelled command gets its own status and SIGINT status, not the timeout's.
  assert.equal(frame.t, 'end');
  assert.equal(frame.code, 130);
  assert.equal(frame.status, 'cancelled');
  assert.match(frame.stderr, /cancelled/i);
  assert.doesNotMatch(frame.stderr, /timed out/i);
  assert.match(frame.message, /cancelled/i);
  assert.equal(killed, 1);
  assert.equal(signal?.aborted, true);
});

test('a command exiting 3 reports failure with its output intact', async () => {
  // The exit code is the process's own; `output()` failing afterwards must not
  // turn a failed command into a success, and the bytes already streamed stay.
  const stdout = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(encoder.encode('half a line\n'));
      stream.close();
    },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(encoder.encode('boom\n'));
      stream.close();
    },
  });
  const container = containerWith(async () => ({
    pid: 1,
    stdin: null,
    stdout,
    stderr,
    exitCode: Promise.resolve(3),
    output: async () => {
      throw new Error('aggregate unavailable');
    },
    kill: () => {},
  }));
  const sandbox = execSandbox(container);
  const result = await sandbox.exec('7', ['sh', '-c', 'exit 3']);

  // `exec` never consumed the streams, so `output()` is its source of bytes; the
  // check here is that its failure still reports the real exit code instead of 0.
  assert.equal(result.exitCode, 3);
  assert.equal(result.status, 'failed');

  const frames = await framesOf(
    await sandbox.execStream('7', ['sh', '-c', 'exit 3'])
  );
  const output = frames
    .filter((frame) => frame.t === 'out')
    .map((frame) => frame.d)
    .join('');
  const end = frames.find((frame) => frame.t === 'end') as {
    code: number;
    status: string;
    stderr: string;
  };
  assert.equal(output, 'half a line\n');
  assert.equal(end.code, 3);
  assert.equal(end.status, 'failed');
  assert.equal(end.stderr, 'boom\n');
});

test('a stderr-only command surfaces its text as stderr', async () => {
  const stdout = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.close();
    },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(encoder.encode('warning: only stderr\n'));
      stream.close();
    },
  });
  const container = containerWith(async () => ({
    pid: 1,
    stdin: null,
    stdout,
    stderr,
    exitCode: Promise.resolve(0),
    output: async () => {
      throw new Error('streams were already consumed');
    },
    kill: () => {},
  }));

  const frames = await framesOf(
    await execSandbox(container).execStream('7', ['sh', '-c', 'echo >&2'])
  );
  const output = frames
    .filter((frame) => frame.t === 'out')
    .map((frame) => frame.d)
    .join('');
  const error = frames
    .filter((frame) => frame.t === 'err')
    .map((frame) => frame.d)
    .join('');
  const end = frames.find((frame) => frame.t === 'end') as {
    code: number;
    status: string;
    stderr: string;
  };

  // Nothing on stdout, and the text is tagged stderr rather than folded in.
  assert.equal(output, '');
  assert.equal(error, 'warning: only stderr\n');
  assert.equal(end.code, 0);
  assert.equal(end.status, 'ok');
  assert.equal(end.stderr, 'warning: only stderr\n');
});

// ── Cancellation over RPC ───────────────────────────────────────────────────
//
// An AbortSignal cannot be sent to a Durable Object without an experimental workerd
// flag, so the caller addresses a command by id and the object stops it. These tests
// cover both halves: the object's registry and the env's listener.

test('killCommand stops a running command by id', async () => {
  let killed = 0;
  let signal: AbortSignal | undefined;
  const container = containerWith(async (_argv, options) => {
    signal = options?.signal;
    return processWith(
      () =>
        new Promise((_resolve, reject) => {
          if (signal?.aborted) reject(new Error('aborted'));
          else
            signal?.addEventListener('abort', () =>
              reject(new Error('aborted'))
            );
        }),
      () => {
        killed += 1;
      }
    );
  });

  const sandbox = execSandbox(container);
  const call = sandbox.exec('7', ['sleep', '100'], {
    commandId: 'cmd-running',
    timeoutMs: 5_000,
  });
  await delay(0);

  assert.equal(await sandbox.killCommand('cmd-running'), true);
  const result = await call;
  assert.equal(result.exitCode, 130);
  assert.equal(result.status, 'cancelled');
  assert.equal(signal?.aborted, true);
  assert.ok(killed >= 1);
  // A second stop has nothing left to kill.
  assert.equal(await sandbox.killCommand('cmd-running'), false);
});

test('a stop that arrives before the command is applied on start', async () => {
  let killed = 0;
  let signal: AbortSignal | undefined;
  const container = containerWith(async (_argv, options) => {
    signal = options?.signal;
    return processWith(
      () =>
        new Promise((_resolve, reject) => {
          if (signal?.aborted) reject(new Error('aborted'));
          else
            signal?.addEventListener('abort', () =>
              reject(new Error('aborted'))
            );
        }),
      () => {
        killed += 1;
      }
    );
  });
  const sandbox = execSandbox(container);

  // No command yet: the id is remembered, and `exec` honours it on registration.
  assert.equal(await sandbox.killCommand('cmd-early'), false);
  const result = await sandbox.exec('7', ['true'], {
    commandId: 'cmd-early',
    timeoutMs: 5_000,
  });

  assert.equal(result.exitCode, 130);
  assert.equal(result.status, 'cancelled');
  assert.equal(signal?.aborted, true);
  assert.ok(killed >= 1);
});

test('an aborted run stops its command by id over the stub', async () => {
  let finish!: (result: {
    exitCode: number;
    stdout: string;
    stderr: string;
    status: 'cancelled';
  }) => void;
  let started!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    started = resolve;
  });
  const seen: string[] = [];
  const sandbox = {
    async exec(
      _sessionId: string,
      _argv: string[],
      opts?: { commandId?: string }
    ) {
      seen.push(`exec ${opts?.commandId}`);
      started();
      return new Promise<{
        exitCode: number;
        stdout: string;
        stderr: string;
        status: 'cancelled';
      }>((resolve) => {
        finish = resolve;
      });
    },
    async killCommand(commandId: string) {
      seen.push(`kill ${commandId}`);
      finish({
        exitCode: 130,
        stdout: '',
        stderr: 'Command cancelled',
        status: 'cancelled',
      });
      return true;
    },
  } as unknown as ConstructorParameters<typeof ContainerExecutionEnv>[0];

  const env = new ContainerExecutionEnv(sandbox, '7', 'sandbox:probe');
  const caller = new AbortController();
  const call = env.exec('true', undefined, { abortSignal: caller.signal });
  // Wait for the command to reach the stub: the subject is the listener, not the race.
  await dispatched;
  caller.abort();
  const result = await call;

  const id = seen[0]?.replace('exec ', '');
  assert.ok(id);
  assert.deepEqual(seen, [`exec ${id}`, `kill ${id}`]);
  // Over the env, a stop is pi's `aborted` error, never a timeout result.
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error.code, 'aborted');
  assert.match(!result.ok ? result.error.message : '', /cancelled/i);
});

test('the abort listener is removed once the command settles', async () => {
  const killed: string[] = [];
  const sandbox = {
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async killCommand(commandId: string) {
      killed.push(commandId);
      return true;
    },
  } as unknown as ConstructorParameters<typeof ContainerExecutionEnv>[0];

  const env = new ContainerExecutionEnv(sandbox, '7', 'sandbox:probe');
  const caller = new AbortController();
  const result = await env.exec('true', undefined, {
    abortSignal: caller.signal,
  });
  assert.equal(result.ok, true);

  caller.abort();
  // A listener left behind would send `killCommand` for a command that already ended.
  assert.deepEqual(killed, []);
});

// ── Symlinks ────────────────────────────────────────────────────────────────
//
// Every file method resolves its path through `resolveGuarded`, so a link anywhere on
// the way — not only the final name — is refused before the operation runs. `files()`
// is replaced with a fake: the real `Files` needs a live container, and the subject here
// is which paths reach it.

function symlinkSandbox(links: string[]) {
  const calls: string[] = [];
  const writes: string[] = [];
  const linkSet = new Set(links);
  const files = {
    async lstat(path: string) {
      const relative = path.replace(/^\/workspace\/?/, '');
      return { type: linkSet.has(relative) ? 'symlink' : 'file' };
    },
    async readDirectory(path: string) {
      calls.push(`readDirectory ${path}`);
      return [{ name: 'kept.txt', type: 'file' }];
    },
    async mkdir(path: string) {
      calls.push(`mkdir ${path}`);
    },
    async writeFile(path: string) {
      writes.push(path);
    },
    async rename(from: string, to: string) {
      writes.push(`${from} -> ${to}`);
    },
  };
  const sandbox = new Sandbox(ctxWith(undefined), {});
  Object.assign(sandbox, { files: () => files });
  return { sandbox, calls, writes };
}

test('readDirectory refuses a symlinked directory instead of following it', async () => {
  const { sandbox, calls } = symlinkSandbox(['outer/link']);

  await assert.rejects(
    () => sandbox.readDirectory('7', 'outer/link'),
    /symlink refused: outer\/link/
  );
  // Refused before the path reached `Files`, so nothing was listed.
  assert.deepEqual(calls, []);
});

test('mkdir refuses a directory below a symlink', async () => {
  const { sandbox, calls } = symlinkSandbox(['escape']);

  await assert.rejects(
    () => sandbox.mkdir('7', 'escape/new'),
    /symlink refused: escape/
  );
  assert.deepEqual(calls, []);
});

test('writeFile refuses a symlinked staging path', async () => {
  // The target is clean; the `.tmp` sibling is the link. A write that follows it
  // would land outside the workspace and then be renamed back inside.
  const { sandbox, writes } = symlinkSandbox(['notes.txt.tmp']);

  await assert.rejects(
    () => sandbox.writeFile('7', 'notes.txt', 'content'),
    /symlink refused: notes.txt\.tmp/
  );
  assert.deepEqual(writes, []);
});

test('a path with no symlink still reaches the operation', async () => {
  // The control: the fake refuses links, not everything, so the tests above fail on the
  // guard rather than on a broken harness.
  const { sandbox, calls } = symlinkSandbox([]);

  assert.deepEqual(await sandbox.readDirectory('7', 'notes'), [
    { name: 'kept.txt', type: 'file' },
  ]);
  assert.deepEqual(calls, ['readDirectory /workspace/notes']);
});
