// The failure paths of the Sandbox Durable Object, without a container.
//
// Nothing tested `sandbox.ts` itself: the existing tests cover the helpers it delegates to.
// It is a Durable Object, and `cloudflare:workers` is a workerd-only module, so
// `tests/stubs/register.mjs` maps the specifier onto a plain class and the object can be
// built here from the same two inputs the platform passes it — `ctx` (container, storage)
// and `env` (BACKUPS). The class under test is the real one; only the container-facing RPCs
// are stubbed, because those need a live container and its `sandbox-shim`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Container,
  DurableObjectState,
  ExecProcess,
} from 'cloudflare:workers';

import type { SandboxEnv } from '@/core/agent-runtime/env';
import { Sandbox } from '@/core/agent-runtime/sandbox';
import {
  manifestKey,
  workspaceKey,
} from '@/core/agent-runtime/workspace-backup';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A `ctx` with the two members this class reads: the container and storage. */
function ctxWith(
  options: { container?: Container; onDeleteAll?: () => void } = {}
): DurableObjectState {
  return {
    container: options.container,
    storage: {
      deleteAll: async () => {
        options.onDeleteAll?.();
      },
    },
  } as unknown as DurableObjectState;
}

/** A container whose `exec` the test chooses; the rest is what `start()` touches. */
function containerWith(
  exec: Container['exec'],
  overrides: { destroy?: () => void } = {}
): Container {
  return {
    running: true,
    images: {},
    start: () => {},
    setInactivityTimeout: () => {},
    destroy: overrides.destroy ?? (() => {}),
    exec,
  } as unknown as Container;
}

/**
 * A container that is up but whose `exec` fails — an evicted or unhealthy instance.
 * Every `Files` operation starts with one of these, so it is the whole container, too.
 */
function unreachableContainer(): Container {
  return containerWith(async () => {
    throw new Error('container unreachable');
  });
}

/** A process whose `output()` is scripted; `kill` is recorded, not signalled. */
function processWith(
  output: ExecProcess['output'],
  onKill?: () => void
): ExecProcess {
  return {
    pid: 1,
    stdin: null,
    // `exec()` reads the result through `output()`; these exist because the type has them.
    stdout: new ReadableStream<Uint8Array>(),
    stderr: new ReadableStream<Uint8Array>(),
    output,
    kill: () => {
      onKill?.();
    },
  } as unknown as ExecProcess;
}

/**
 * A Sandbox whose container is the fake.
 *
 * `ensureWorkspace` is stubbed: it walks the container's `Files` shim (`sandbox-shim` over
 * exec streams), which is a live-container protocol; the subject here is what `exec` makes
 * of the process it is given.
 */
function execSandbox(container: Container): Sandbox {
  const sandbox = new Sandbox(ctxWith({ container }), {});
  Object.assign(sandbox, { ensureWorkspace: async () => '/workspace' });
  return sandbox;
}

interface FakeBucket {
  /** Keys written, in order: the manifest has to be last. */
  readonly puts: string[];
  /** Keys read, in order. */
  readonly gets: string[];
  readonly objects: Map<string, Uint8Array>;
  readonly bucket: R2Bucket;
}

/** An R2 bucket in memory: enough for the backup keys and the manifest. */
function bucketWith(entries: Record<string, string> = {}): FakeBucket {
  const objects = new Map<string, Uint8Array>(
    Object.entries(entries).map(
      ([key, value]) => [key, encoder.encode(value)] as [string, Uint8Array]
    )
  );
  const puts: string[] = [];
  const gets: string[] = [];
  const bucket = {
    async get(key: string) {
      gets.push(key);
      const body = objects.get(key);
      if (!body) return null;
      return {
        key,
        size: body.byteLength,
        arrayBuffer: async () => body.slice().buffer,
        text: async () => decoder.decode(body),
      };
    },
    async put(key: string, value: string | Uint8Array) {
      puts.push(key);
      objects.set(
        key,
        typeof value === 'string' ? encoder.encode(value) : value
      );
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async list() {
      return {
        objects: [...objects.keys()].map((key) => ({ key, size: 0 })),
        truncated: false,
      };
    },
  } as unknown as R2Bucket;
  return { puts, gets, objects, bucket };
}

/** A Sandbox with the given bindings; the workspace RPCs are stubbed per test. */
function syncSandbox(
  options: { bucket?: R2Bucket; container?: Container } = {}
): Sandbox {
  return new Sandbox(ctxWith({ container: options.container }), {
    BACKUPS: options.bucket,
  } satisfies SandboxEnv);
}

test('exec reports a timeout as exit 124 and kills the process', async () => {
  let killed = false;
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
        killed = true;
      }
    );
  });

  const result = await execSandbox(container).exec('7', ['sleep', '100'], {
    timeoutMs: 20,
  });

  assert.deepEqual(result, {
    exitCode: 124,
    stdout: '',
    stderr: 'Command timed out after 20ms',
  });
  // 124 is pi's timeout convention. The kill is explicit because aborting the signal does
  // not necessarily stop the child.
  assert.equal(killed, true);
  assert.equal(signal?.aborted, true);
});

test('exec clears its timer, so nothing aborts after the call settles', async () => {
  let signal: AbortSignal | undefined;
  const container = containerWith(async (_argv, options) => {
    signal = options?.signal;
    return processWith(async () => ({
      exitCode: 0,
      stdout: encoder.encode(''),
      stderr: encoder.encode(''),
    }));
  });

  const result = await execSandbox(container).exec('7', ['true'], {
    timeoutMs: 20,
  });
  assert.equal(result.exitCode, 0);

  // The command settled inside the timeout; a timer left running would abort the controller
  // after the result was already handed to the model.
  await delay(80);
  assert.equal(signal?.aborted, false);
});

test('a non-zero exit is a result, not an exception', async () => {
  const container = containerWith(async () =>
    processWith(async () => ({
      exitCode: 2,
      stdout: encoder.encode('half a line\n'),
      stderr: encoder.encode('npm: command failed\n'),
    }))
  );

  // pi turns this into a tool result. Throwing here would read to the model as a broken
  // tool instead of a command that exited non-zero.
  assert.deepEqual(
    await execSandbox(container).exec('7', ['sh', '-c', 'exit 2']),
    {
      exitCode: 2,
      stdout: 'half a line\n',
      stderr: 'npm: command failed\n',
    }
  );
});

test('a failure that is not a timeout still throws', async () => {
  // Only an abort becomes a result: a transport failure must stay an error, or a broken
  // sandbox would look like a command that ran and timed out.
  await assert.rejects(
    () => execSandbox(unreachableContainer()).exec('7', ['ls']),
    /container unreachable/
  );
});

test('dispose still clears storage when the container is already gone', async () => {
  let cleared = 0;
  let destroyed = 0;
  const sandbox = new Sandbox(
    ctxWith({
      container: containerWith(
        async () => {
          throw new Error('never exec');
        },
        {
          destroy: () => {
            destroyed += 1;
            throw new Error('container already gone');
          },
        }
      ),
      onDeleteAll: () => {
        cleared += 1;
      },
    }),
    {}
  );

  // An unreachable container must not leave the conversation undeletable: the failure is
  // swallowed and the storage is cleared anyway.
  await sandbox.dispose();
  assert.equal(destroyed, 1);
  assert.equal(cleared, 1);
});

test('dispose clears storage when no container is configured at all', async () => {
  let cleared = 0;
  const sandbox = new Sandbox(
    ctxWith({
      onDeleteAll: () => {
        cleared += 1;
      },
    }),
    {}
  );

  await sandbox.dispose();
  assert.equal(cleared, 1);
});

test('a missing backup binding is reported, not thrown', async () => {
  const sandbox = syncSandbox();
  const expected = { files: 0, bytes: 0, skipped: [], reason: 'no-binding' };
  assert.deepEqual(await sandbox.syncUp('7'), expected);
  assert.deepEqual(await sandbox.syncDown('7'), expected);
});

test('an empty workspace never overwrites an existing backup', async () => {
  const backups = bucketWith({
    [manifestKey('7')]: JSON.stringify({
      version: 1,
      savedAt: 'then',
      files: [{ path: 'notes.txt', size: 4 }],
    }),
  });

  // The container is unreachable, so the workspace reads as empty. That is the shape of the
  // incident: a failed restore followed by an "empty" backup destroyed the only copy.
  const result = await syncSandbox({
    container: unreachableContainer(),
    bucket: backups.bucket,
  }).syncUp('7');

  assert.deepEqual(result, {
    files: 0,
    bytes: 0,
    skipped: [],
    reason: 'empty-workspace-kept-backup',
  });
  // Nothing was written: the file was not re-uploaded and the manifest was not replaced.
  assert.deepEqual(backups.puts, []);
});

test('an unreadable workspace is not recorded as an empty one', async () => {
  // No prior manifest, so the empty-workspace guard above cannot fire. The container is
  // unreachable, `collectWorkspace` sees no files, and the two possible states — "there is
  // nothing" and "could not look" — used to be the same value. Writing an empty manifest
  // would record a state nobody observed; a retry would have replaced it, but until then
  // the only trace of a real backup was the lie.
  const backups = bucketWith({});

  const result = await syncSandbox({
    container: unreachableContainer(),
    bucket: backups.bucket,
  }).syncUp('7');

  assert.deepEqual(result, {
    files: 0,
    bytes: 0,
    skipped: [],
    reason: 'collect-failed',
  });
  // Neither the manifest nor any object was written.
  assert.deepEqual(backups.puts, []);
});

test('a restore that cannot reach the container is reported, not thrown', async () => {
  const backups = bucketWith({
    [manifestKey('7')]: JSON.stringify({
      version: 1,
      savedAt: 'then',
      files: [
        { path: 'notes/a.txt', size: 1 },
        { path: 'notes/b.txt', size: 2 },
      ],
    }),
    [workspaceKey('7', 'notes/a.txt')]: 'a',
    [workspaceKey('7', 'notes/b.txt')]: 'bb',
  });

  // A restore that reaches R2 but not the disk is reported per file, with its cause, and the
  // run continues: `restore-failed` is what the caller acts on.
  const result = await syncSandbox({
    container: unreachableContainer(),
    bucket: backups.bucket,
  }).syncDown('7');

  assert.equal(result.reason, 'restore-failed');
  assert.equal(result.files, 0);
  assert.equal(result.bytes, 0);
  assert.equal(result.skipped.length, 2);
  assert.match(result.skipped[0], /^notes\/a\.txt: /);
  assert.match(result.skipped[1], /^notes\/b\.txt: /);
});

test('a restore counts only the files that landed', async () => {
  const backups = bucketWith({
    [manifestKey('7')]: JSON.stringify({
      version: 1,
      savedAt: 'then',
      files: [
        { path: 'notes/kept.txt', size: 4 },
        { path: 'gone.txt', size: 1 },
        { path: 'notes/full.txt', size: 3 },
      ],
    }),
    [workspaceKey('7', 'notes/kept.txt')]: 'kept',
    [workspaceKey('7', 'notes/full.txt')]: 'no!',
  });

  const sandbox = syncSandbox({ bucket: backups.bucket });
  Object.assign(sandbox, {
    // An empty disk, and one write that fails the way a full disk does.
    readDirectory: async () => [],
    writeFile: async (_sessionId: string, path: string) => {
      if (path.endsWith('full.txt')) throw new Error('no space left');
    },
  });

  const result = await sandbox.syncDown('7');

  assert.equal(result.files, 1);
  assert.equal(result.bytes, 4);
  assert.equal(result.reason, 'restored');
  // Missing in R2 and failed on disk are both reported; only what landed counts, or a
  // half-restore reads as success.
  assert.deepEqual(result.skipped, [
    'gone.txt',
    'notes/full.txt: no space left',
  ]);
});

test('a restore leaves a workspace that already has files alone', async () => {
  const backups = bucketWith({
    [manifestKey('7')]: JSON.stringify({
      version: 1,
      savedAt: 'then',
      files: [],
    }),
  });
  const sandbox = syncSandbox({ bucket: backups.bucket });
  Object.assign(sandbox, {
    readDirectory: async () => [{ name: 'kept.txt', type: 'file' }],
  });

  // A warm container keeps its files. Restoring over it would resurrect what the user
  // deleted, so the manifest is not even read.
  assert.deepEqual(await sandbox.syncDown('7'), {
    files: 0,
    bytes: 0,
    skipped: [],
    reason: 'workspace-not-empty',
  });
  assert.deepEqual(backups.gets, []);
});

test('an unknown manifest version is skipped, not fatal', async () => {
  const backups = bucketWith({
    [manifestKey('7')]: JSON.stringify({
      version: 2,
      savedAt: 'then',
      files: [],
    }),
  });
  const sandbox = syncSandbox({ bucket: backups.bucket });
  Object.assign(sandbox, { readDirectory: async () => [] });

  assert.deepEqual(await sandbox.syncDown('7'), {
    files: 0,
    bytes: 0,
    skipped: ['unknown manifest version'],
  });
  // Nothing under the prefix is read for a manifest it cannot interpret.
  assert.deepEqual(backups.gets, [manifestKey('7')]);
});

test('a backup writes every file before the manifest that lists them', async () => {
  const backups = bucketWith();
  const sandbox = syncSandbox({ bucket: backups.bucket });
  Object.assign(sandbox, {
    readDirectory: async (_sessionId: string, path: string) =>
      path === '.'
        ? [
            { name: 'notes', type: 'directory' },
            { name: 'node_modules', type: 'directory' },
            { name: 'README.md', type: 'file' },
          ]
        : [{ name: 'state.txt', type: 'file' }],
    readFile: async (_sessionId: string, path: string) => ({
      body: encoder.encode(path === 'README.md' ? '# hi' : 'kept'),
      size: 4,
    }),
  });

  const result = await sandbox.syncUp('7');

  assert.deepEqual(result, {
    files: 2,
    bytes: 8,
    skipped: ['node_modules/'],
  });
  // The manifest goes last: one that lists a file which was never stored would fail the
  // restore on a path that does not exist.
  assert.equal(backups.puts.at(-1), manifestKey('7'));
  assert.deepEqual(backups.puts.slice(0, -1).sort(), [
    workspaceKey('7', 'README.md'),
    workspaceKey('7', 'notes/state.txt'),
  ]);
  const manifest = JSON.parse(
    decoder.decode(backups.objects.get(manifestKey('7')))
  );
  assert.deepEqual(
    manifest.files.map((file: { path: string }) => file.path).sort(),
    ['README.md', 'notes/state.txt']
  );
  assert.match(manifest.savedAt, /^\d{4}-\d{2}-\d{2}T/);
});
