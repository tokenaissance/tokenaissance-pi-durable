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

// The route's decision layer, run against the real `Sandbox.syncDown`: the restore is
// the part a fake would paper over, and this file already builds the object without a
// container.
import { serveWorkspaceRequest } from '../src/routes/api/agent/sessions/$id/files';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface FakeStorage {
  readonly map: Map<string, unknown>;
  readonly storage: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
    deleteAll(): Promise<void>;
  };
}

/**
 * An in-memory `DurableObjectStorage`.
 *
 * The restore watermark lives here, and this storage is the part of the object that
 * survives an eviction: a second `Sandbox` built over the same map is the same object
 * coming back with a new instance.
 */
function storageWith(entries: Record<string, unknown> = {}): FakeStorage {
  const map = new Map(Object.entries(entries));
  return {
    map,
    storage: {
      get: async (key: string) => map.get(key),
      put: async (key: string, value: unknown) => {
        map.set(key, value);
      },
      delete: async (key: string) => map.delete(key),
      deleteAll: async () => {
        map.clear();
      },
    },
  };
}

/** A `ctx` with the two members this class reads: the container and storage. */
function ctxWith(
  options: {
    container?: Container;
    onDeleteAll?: () => void;
    storage?: FakeStorage['storage'];
    /** The object's own name; the backup prefix and the container address derive from it. */
    name?: string;
  } = {}
): DurableObjectState {
  const storage = options.storage ?? storageWith().storage;
  if (options.onDeleteAll) {
    const clear = storage.deleteAll;
    storage.deleteAll = async () => {
      await clear();
      options.onDeleteAll?.();
    };
  }
  return {
    id: { name: options.name ?? '7' },
    container: options.container,
    storage,
  } as unknown as DurableObjectState;
}

/** A container whose `exec` the test chooses; the rest is what `start()` touches. */
function containerWith(
  exec: Container['exec'],
  overrides: {
    destroy?: Container['destroy'];
    setInactivityTimeout?: Container['setInactivityTimeout'];
  } = {}
): Container {
  return {
    running: true,
    images: {},
    start: () => {},
    setInactivityTimeout: overrides.setInactivityTimeout ?? (async () => {}),
    destroy: overrides.destroy ?? (async () => {}),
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
function bucketWith(
  entries: Record<string, string> = {},
  options: { failGet?: (key: string) => boolean } = {}
): FakeBucket {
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
      // A read that fails is how the object dies mid-restore: the walk stops, and the
      // files after the failure are never reached.
      if (options.failGet?.(key)) throw new Error('R2 unavailable');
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
  options: {
    bucket?: R2Bucket;
    container?: Container;
    storage?: FakeStorage['storage'];
    name?: string;
  } = {}
): Sandbox {
  return new Sandbox(
    ctxWith({
      container: options.container,
      storage: options.storage,
      name: options.name,
    }),
    {
      BACKUPS: options.bucket,
    } satisfies SandboxEnv
  );
}

/**
 * Runs `body` with `console.error` captured: the failure paths log there on purpose,
 * and a test that asserts the log should not print it.
 */
async function capturingLogs<T>(
  body: () => Promise<T>
): Promise<{ result: T; logged: string[] }> {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  };
  try {
    return { result: await body(), logged };
  } finally {
    console.error = original;
  }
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

  const result = await execSandbox(container).exec(['sleep', '100'], {
    timeoutMs: 20,
  });

  assert.deepEqual(result, {
    exitCode: 124,
    stdout: '',
    stderr: 'Command timed out after 20ms',
    status: 'timeout',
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

  const result = await execSandbox(container).exec(['true'], {
    timeoutMs: 20,
  });
  assert.equal(result.exitCode, 0);

  // The command settled inside the timeout; a timer left running would abort the controller
  // after the result was already handed to the model.
  await delay(80);
  assert.equal(signal?.aborted, false);
});

test('a command exiting 3 reports failure with its output intact', async () => {
  const container = containerWith(async () =>
    processWith(async () => ({
      exitCode: 3,
      stdout: encoder.encode('half a line\n'),
      stderr: encoder.encode('npm: command failed\n'),
    }))
  );

  // pi turns this into a tool result. Throwing here would read to the model as a broken
  // tool instead of a command that exited non-zero.
  assert.deepEqual(await execSandbox(container).exec(['sh', '-c', 'exit 3']), {
    exitCode: 3,
    stdout: 'half a line\n',
    stderr: 'npm: command failed\n',
    status: 'failed',
  });
});

test('a failure that is not a timeout still throws', async () => {
  // Only an abort becomes a result: a transport failure must stay an error, or a broken
  // sandbox would look like a command that ran and timed out.
  await assert.rejects(
    () => execSandbox(unreachableContainer()).exec(['ls']),
    /container unreachable/
  );
});

test('dispose still clears storage when the container is already gone', async () => {
  let cleared = 0;
  let destroyed = 0;
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  };
  try {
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
    // logged, not thrown past the caller, and the storage is cleared anyway.
    await sandbox.dispose();
  } finally {
    console.error = originalError;
  }
  assert.equal(destroyed, 1);
  assert.equal(cleared, 1);
  assert.match(logged.join('\n'), /sandbox\.destroy_failed/);
});

test('dispose awaits both container promises before clearing storage', async () => {
  const order: string[] = [];
  let releaseTimeout!: () => void;
  let releaseDestroy!: () => void;
  const timeoutGate = new Promise<void>((resolve) => {
    releaseTimeout = resolve;
  });
  const destroyGate = new Promise<void>((resolve) => {
    releaseDestroy = resolve;
  });

  const sandbox = new Sandbox(
    ctxWith({
      container: containerWith(
        async () => {
          throw new Error('never exec');
        },
        {
          setInactivityTimeout: async () => {
            await timeoutGate;
            order.push('inactivity-timeout');
          },
          destroy: async () => {
            await destroyGate;
            order.push('destroy');
          },
        }
      ),
      onDeleteAll: () => {
        order.push('deleteAll');
      },
    }),
    {}
  );

  const disposed = sandbox.dispose();
  await delay(0);
  // Both platform calls are promises: neither has settled, so nothing has happened.
  assert.deepEqual(order, []);

  releaseTimeout();
  await delay(0);
  // The timeout settled; the container is now asked to stop, and still runs.
  assert.deepEqual(order, ['inactivity-timeout']);

  releaseDestroy();
  await disposed;
  // Storage is cleared only after both promises settled, in that order.
  assert.deepEqual(order, ['inactivity-timeout', 'destroy', 'deleteAll']);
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

test('dispose kills a running command before it destroys the container', async () => {
  let kills = 0;
  let signal: AbortSignal | undefined;
  let abortedAtDestroy: boolean | undefined;
  let killsAtDestroy = -1;

  const container = containerWith(
    async (_argv, options) => {
      signal = options?.signal;
      // A child that is still running: it ends only because its signal is aborted.
      return processWith(
        () =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () =>
              reject(new Error('aborted'))
            );
          }),
        () => {
          kills += 1;
        }
      );
    },
    {
      destroy: async () => {
        abortedAtDestroy = signal?.aborted;
        killsAtDestroy = kills;
      },
    }
  );

  const sandbox = execSandbox(container);
  const call = sandbox.exec(['sleep', '100'], { timeoutMs: 60_000 });
  // Let the call reach the container and register its command before teardown runs.
  await delay(0);
  assert.equal(signal?.aborted, false);

  await sandbox.dispose();
  const result = await call;

  // The command was stopped by the teardown, not left for the container to reaping.
  assert.equal(result.status, 'cancelled');
  assert.equal(signal?.aborted, true);
  // The guarantee `dispose` owns: by the time the container is told to stop, both the
  // controller and the child have been signalled. Before this, `killAll` was reachable
  // only through `cleanup`, which pi-durable never calls.
  assert.equal(abortedAtDestroy, true);
  assert.ok(killsAtDestroy >= 1, `kills at destroy: ${killsAtDestroy}`);
});

test('dispose returns even with a command that never exits', async () => {
  let kills = 0;
  const container = containerWith(async () =>
    processWith(
      // A hung child: `output()` never settles, even when the signal aborts, so a
      // teardown that waited for the command could never return.
      () => new Promise(() => {}),
      () => {
        kills += 1;
      }
    )
  );

  const sandbox = execSandbox(container);
  // A short per-call timeout: the test does not leave a 30 s timer behind, and the shot
  // at 20 ms cannot make the hung `output()` settle either.
  void sandbox.exec(['sleep', '100'], { timeoutMs: 20 }).catch(() => undefined);
  await delay(0);

  const outcome = await Promise.race([
    sandbox.dispose().then(() => 'disposed'),
    delay(250).then(() => 'hung'),
  ]);

  assert.equal(outcome, 'disposed');
  assert.ok(kills >= 1);
});

test('a kill that fails is logged, and dispose still finishes', async () => {
  const container = containerWith(async () =>
    processWith(
      () => new Promise(() => {}),
      () => {
        throw new Error('no such process');
      }
    )
  );

  const { result, logged } = await capturingLogs(async () => {
    const sandbox = execSandbox(container);
    void sandbox
      .exec(['sleep', '100'], { timeoutMs: 20 })
      .catch(() => undefined);
    await delay(0);
    await sandbox.dispose();
    return 'disposed';
  });

  // A failed kill is a fact for the operator, not an exception for the caller: the
  // conversation still has to be destroyable.
  assert.equal(result, 'disposed');
  assert.match(logged.join('\n'), /"event":"sandbox\.kill_failed"/);
  assert.match(logged.join('\n'), /no such process/);
});

test('a missing backup binding is reported, not thrown', async () => {
  const sandbox = syncSandbox();
  const expected = { files: 0, bytes: 0, skipped: [], reason: 'no-binding' };
  assert.deepEqual(await sandbox.syncUp(), expected);
  assert.deepEqual(await sandbox.syncDown(), expected);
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
  }).syncUp();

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
  }).syncUp();

  assert.deepEqual(result, {
    files: 0,
    bytes: 0,
    skipped: [],
    reason: 'collect-failed',
  });
  // Neither the manifest nor any object was written.
  assert.deepEqual(backups.puts, []);
});

test('a restore that cannot list the workspace fails, and logs why', async () => {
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

  // The old code caught this listing error and read it as an empty workspace: every
  // file was then skipped for its own reason, and "restored 0" looked like a restore
  // that had run. A list failure is now its own outcome, with the cause attached.
  const { result, logged } = await capturingLogs(() =>
    syncSandbox({
      container: unreachableContainer(),
      bucket: backups.bucket,
    }).syncDown()
  );

  assert.equal(result.reason, 'restore-list-failed');
  assert.equal(result.files, 0);
  assert.equal(result.bytes, 0);
  assert.deepEqual(result.skipped, ['listing failed: container unreachable']);
  // Nothing under the prefix is read: there is no workspace to restore into.
  assert.deepEqual(backups.gets, []);
  assert.match(logged.join('\n'), /"event":"session\.restore_list_failed"/);
  assert.match(logged.join('\n'), /container unreachable/);
});

test('a restore that reaches R2 but not the disk is reported per file', async () => {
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

  const sandbox = syncSandbox({
    container: unreachableContainer(),
    bucket: backups.bucket,
  });
  // The listing succeeds — a restarted container does have an empty disk; the writes
  // are what fails, and each is reported with its cause.
  Object.assign(sandbox, { readDirectory: async () => [] });

  const { result } = await capturingLogs(() => sandbox.syncDown());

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
    writeFile: async (path: string) => {
      if (path.endsWith('full.txt')) throw new Error('no space left');
    },
  });

  const result = await sandbox.syncDown();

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

test('a restore that stops halfway resumes from the watermark and keeps newer files', async () => {
  const savedAt = '2026-01-02T03:04:05.000Z';
  const backup = {
    version: 1,
    savedAt,
    files: ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((path) => ({
      path,
      size: 1,
    })),
  };
  let fail = true;
  const backups = bucketWith(
    {
      [manifestKey('7')]: JSON.stringify(backup),
      [workspaceKey('7', 'a.txt')]: 'a',
      [workspaceKey('7', 'b.txt')]: 'b',
      [workspaceKey('7', 'c.txt')]: 'c',
      [workspaceKey('7', 'd.txt')]: 'd',
    },
    // How the object dies mid-restore: the third read never answers.
    { failGet: (key) => fail && key === workspaceKey('7', 'c.txt') }
  );

  // The object's storage survives eviction; the instance does not.
  const storage = storageWith();
  const firstWrites: string[] = [];
  const first = syncSandbox({
    bucket: backups.bucket,
    storage: storage.storage,
  });
  Object.assign(first, {
    readDirectory: async () => [],
    writeFile: async (path: string) => {
      firstWrites.push(path);
    },
  });

  await assert.rejects(() => first.syncDown(), /R2 unavailable/);
  // Two files landed, and the marker says exactly where the walk stopped.
  assert.deepEqual(firstWrites, ['a.txt', 'b.txt']);
  assert.deepEqual(storage.map.get('restore:7'), {
    savedAt,
    restored: 2,
    lastKey: workspaceKey('7', 'b.txt'),
  });

  // The next boot: a new instance over the same storage and the same backup.
  fail = false;
  const secondWrites: string[] = [];
  const backupMs = Date.parse(savedAt);
  const second = syncSandbox({
    bucket: backups.bucket,
    storage: storage.storage,
  });
  Object.assign(second, {
    // The container still holds the first half, plus `d.txt`, which a later run wrote
    // after the failure. `c.txt` is the one file the restore never reached.
    readDirectory: async () => [
      { name: 'a.txt', type: 'file' },
      { name: 'b.txt', type: 'file' },
      { name: 'd.txt', type: 'file' },
    ],
    lastModified: async (path: string) =>
      path.endsWith('d.txt') ? backupMs + 60_000 : backupMs,
    writeFile: async (path: string) => {
      secondWrites.push(path);
    },
  });

  const result = await second.syncDown();

  // Only the remainder. Re-walking from the top would rewrite a and b and clobber d,
  // which is newer than the snapshot the backup owns.
  assert.deepEqual(secondWrites, ['c.txt']);
  assert.equal(result.files, 1);
  assert.equal(result.bytes, 1);
  assert.equal(result.reason, 'restored');
  assert.deepEqual(result.skipped, ['d.txt (newer than the backup)']);
  // Finished: the marker is gone, so a later boot does not resume a completed restore.
  assert.equal(storage.map.has('restore:7'), false);
});

test('a fresh container re-walks the whole manifest even with a watermark', async () => {
  const savedAt = '2026-01-02T03:04:05.000Z';
  const backup = {
    version: 1,
    savedAt,
    files: ['a.txt', 'b.txt', 'c.txt'].map((path) => ({ path, size: 1 })),
  };
  const backups = bucketWith({
    [manifestKey('7')]: JSON.stringify(backup),
    [workspaceKey('7', 'a.txt')]: 'a',
    [workspaceKey('7', 'b.txt')]: 'b',
    [workspaceKey('7', 'c.txt')]: 'c',
  });

  // The object kept its marker, but the container did not: its disk is fresh, so the
  // files the marker says were restored are gone. Resuming after them would leave a and
  // b missing from the workspace forever.
  const storage = storageWith({
    'restore:7': { savedAt, restored: 2, lastKey: workspaceKey('7', 'b.txt') },
  });
  const writes: string[] = [];
  const sandbox = syncSandbox({
    bucket: backups.bucket,
    storage: storage.storage,
  });
  Object.assign(sandbox, {
    readDirectory: async () => [],
    lastModified: async () => null,
    writeFile: async (path: string) => {
      writes.push(path);
    },
  });

  const result = await sandbox.syncDown();

  assert.deepEqual(writes, ['a.txt', 'b.txt', 'c.txt']);
  assert.equal(result.files, 3);
  assert.equal(result.reason, 'restored');
  assert.equal(storage.map.has('restore:7'), false);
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
  assert.deepEqual(await sandbox.syncDown(), {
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

  assert.deepEqual(await sandbox.syncDown(), {
    files: 0,
    bytes: 0,
    skipped: ['unknown manifest version'],
  });
  // Nothing under the prefix is read for a manifest it cannot interpret.
  assert.deepEqual(backups.gets, [manifestKey('7')]);
});

test('an empty manifest restores nothing instead of reporting a warm workspace', async () => {
  // `syncUp` records one when nothing has ever been backed up; restoring it is a
  // no-op, and "workspace-not-empty" would describe a container nobody looked at.
  const backups = bucketWith({
    [manifestKey('7')]: JSON.stringify({
      version: 1,
      savedAt: 'then',
      files: [],
    }),
  });
  const sandbox = syncSandbox({ bucket: backups.bucket });
  Object.assign(sandbox, { readDirectory: async () => [] });

  assert.deepEqual(await sandbox.syncDown(), {
    files: 0,
    bytes: 0,
    skipped: [],
    reason: 'restore-failed',
  });
});

test('a backup writes every file before the manifest that lists them', async () => {
  const backups = bucketWith();
  const sandbox = syncSandbox({ bucket: backups.bucket });
  Object.assign(sandbox, {
    readDirectory: async (path: string) =>
      path === '.'
        ? [
            { name: 'notes', type: 'directory' },
            { name: 'node_modules', type: 'directory' },
            { name: 'README.md', type: 'file' },
          ]
        : [{ name: 'state.txt', type: 'file' }],
    readFile: async (path: string) => ({
      body: encoder.encode(path === 'README.md' ? '# hi' : 'kept'),
      size: 4,
    }),
  });

  const result = await sandbox.syncUp();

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

test('the files route restores a cold workspace before it lists it', async () => {
  // The real `Sandbox.syncDown` over an in-memory bucket: the route's job is to call
  // it before `readDirectory`, and the fake below makes a cold disk observable.
  const workspace = 'user-1:7';
  const backups = bucketWith({
    [manifestKey(workspace)]: JSON.stringify({
      version: 1,
      savedAt: 'then',
      files: [{ path: 'state.txt', size: 3 }],
    }),
    [workspaceKey(workspace, 'state.txt')]: 'ok!',
  });

  const sandbox = syncSandbox({ bucket: backups.bucket, name: workspace });
  const disk = new Map<string, Uint8Array>();
  Object.assign(sandbox, {
    readDirectory: async () =>
      [...disk.keys()].map((path) => ({
        name: path.slice(path.lastIndexOf('/') + 1),
        type: 'file',
      })),
    writeFile: async (path: string, content: Uint8Array) => {
      disk.set(path, content);
    },
    stat: async (path: string) => ({
      type: 'file',
      size: disk.get(path)?.byteLength ?? 0,
    }),
  });

  const response = await serveWorkspaceRequest({
    method: 'GET',
    url: new URL('https://app.test/api/agent/sessions/7/files?dir='),
    body: null,
    headers: new Headers(),
    ownsConversation: async () => true,
    openSandbox: () => sandbox,
  });

  assert.equal(response.status, 200);
  const json = (await response.json()) as {
    data: { entries: Array<{ name: string; size?: number }> };
  };
  // Without the restore this was `entries: []` on a cold container — indistinguishable
  // from a conversation that never wrote a file.
  assert.deepEqual(json.data.entries, [
    { name: 'state.txt', path: 'state.txt', kind: 'file', size: 3 },
  ]);
  assert.equal(new TextDecoder().decode(disk.get('state.txt')), 'ok!');
});

test('removing a backup deletes every page of the prefix, not just the first', async () => {
  const prefix = 'workspaces/7/';
  const keys = new Map<string, number>([
    [`${prefix}manifest.json`, 1],
    [`${prefix}notes/a.txt`, 1],
    [`${prefix}notes/b.txt`, 1],
    [`${prefix}out/c.txt`, 1],
    [`${prefix}out/d.txt`, 1],
    // A conversation whose id only starts with "7" is not this one's to delete.
    ['workspaces/77/manifest.json', 1],
  ]);
  const pageSize = 2;
  let lists = 0;
  const bucket = {
    async list({ prefix: search }: { prefix: string }) {
      lists += 1;
      const page = [...keys.keys()]
        .filter((key) => key.startsWith(search))
        .slice(0, pageSize);
      return {
        objects: page.map((key) => ({ key, size: keys.get(key) ?? 0 })),
        truncated: page.length === pageSize,
      };
    },
    async delete(key: string) {
      keys.delete(key);
    },
  } as unknown as R2Bucket;

  await syncSandbox({ bucket }).removeBackup();

  // One pass deleted one page and left the rest in the bucket, where a later restore
  // would bring a removed conversation back. The loop keeps listing until the prefix
  // answers empty: 2 + 2 + 1 deleted, then the empty pass.
  assert.deepEqual([...keys.keys()], ['workspaces/77/manifest.json']);
  assert.equal(lists, 4);
});
