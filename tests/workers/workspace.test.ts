// The workspace DO against real Durable Object storage.
//
// What is real here: the object's SQLite storage, `Workspace`'s schema, the
// filesystem writes and reads, the RPC handle `getWorkspace()` dials, the R2
// bucket, and the import/export passes over both. What is not exercised yet:
// backends (phase 2) and the container bridge in production wiring (phase 1's
// module is covered by `workspace-bridge.test.ts`).
//
// The fresh `Workspace` over the same `state.storage` stands in for an object
// wake: if the bytes only lived in the first instance, that read would fail.
import { Workspace } from '@cloudflare/computer';
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type { AgentSession } from '@/core/agent-runtime/agent-session';
import type { ConversationWorkspace } from '@/core/agent-runtime/workspace';
import {
  manifestKey,
  MAX_FILE_BYTES,
  workspaceKey,
} from '@/core/agent-runtime/workspace-backup';
import {
  EXPORT_SUMMARY_KEY,
  exportedProofKey,
  exportWorkspace,
  type ExportBucket,
  type ExportProof,
  type ExportStorage,
} from '@/core/agent-runtime/workspace-export';
import {
  importedKey,
  importWorkspace,
  type ImportBucket,
  type ImportFs,
  type ImportStorage,
} from '@/core/agent-runtime/workspace-import';

const encoder = new TextEncoder();

/** One JSON object from the real bucket, or null when it was never written. */
async function readJson<T>(key: string): Promise<T | null> {
  const object = await env.BACKUPS.get(key);
  return object ? (JSON.parse(await object.text()) as T) : null;
}

/** Put files into a conversation's real SQLite workspace. */
async function seedWorkspace(
  name: string,
  files: Record<string, string>
): Promise<void> {
  const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(`ws:${name}`));
  await runInDurableObject(stub, async (instance: ConversationWorkspace) => {
    for (const [path, body] of Object.entries(files)) {
      const target = `/workspace/${path}`;
      const parent = target.slice(0, target.lastIndexOf('/'));
      await instance.workspace.fs.mkdir(parent, { recursive: true });
      await instance.workspace.fs.writeFile(target, body);
    }
  });
}

/** An outcome that must be a refusal. */
async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'served';
  } catch (error) {
    return error instanceof Error ? error.name : String(error);
  }
}

describe('ConversationWorkspace', () => {
  it('keeps files in SQLite across a fresh Workspace over the same storage', async () => {
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName('user-1:1'));

    const stats = await runInDurableObject(
      stub,
      async (instance: ConversationWorkspace, state) => {
        await instance.workspace.fs.mkdir('/workspace', { recursive: true });
        await instance.workspace.fs.writeFile('/workspace/notes.txt', 'hello');

        const reopened = new Workspace({ storage: state.storage });
        try {
          expect(
            await reopened.fs.readFile('/workspace/notes.txt', 'utf8')
          ).toBe('hello');
        } finally {
          await reopened.close();
        }

        const measured = await instance.stats();
        await instance.dispose();
        return measured;
      }
    );

    expect(stats).toEqual({ bytes: 5, files: 1 });
  });

  it('serves that file through the RPC handle getWorkspace expects', async () => {
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName('user-2:1'));

    await runInDurableObject(stub, async (instance: ConversationWorkspace) => {
      await instance.workspace.fs.mkdir('/workspace', { recursive: true });
      await instance.workspace.fs.writeFile('/workspace/rpc.txt', 'rpc');
    });

    const remote = await stub.__getWorkspaceStub();
    expect(await remote.fs.readFile('/workspace/rpc.txt', 'utf8')).toBe('rpc');
    remote[Symbol.dispose]();
  });

  it('counts only files under /workspace', async () => {
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName('user-3:1'));

    const stats = await runInDurableObject(
      stub,
      async (instance: ConversationWorkspace) => {
        await instance.workspace.fs.mkdir('/workspace/nested', {
          recursive: true,
        });
        await instance.workspace.fs.writeFile('/workspace/a.txt', '1234');
        await instance.workspace.fs.writeFile('/workspace/nested/b.txt', '12');
        await instance.workspace.fs.mkdir('/elsewhere', { recursive: true });
        await instance.workspace.fs.writeFile('/elsewhere/c.txt', '123456789');
        return instance.stats();
      }
    );

    expect(stats).toEqual({ bytes: 6, files: 2 });
  });
});

describe('importing the R2 backup into the workspace', () => {
  it('writes a v1 manifest through fs, then refuses to run twice', async () => {
    const name = 'user-import-1:1';
    const savedAt = '2026-01-02T03:04:05.000Z';
    const nested = encoder.encode('hello');
    const flat = encoder.encode('hi');

    await env.BACKUPS.put(
      manifestKey(name),
      JSON.stringify({
        version: 1,
        savedAt,
        files: [
          { path: 'notes/a.txt', size: nested.byteLength },
          { path: 'b.txt', size: flat.byteLength },
        ],
      })
    );
    await env.BACKUPS.put(workspaceKey(name, 'notes/a.txt'), nested);
    await env.BACKUPS.put(workspaceKey(name, 'b.txt'), flat);

    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    const outcome = await runInDurableObject(
      stub,
      async (instance: ConversationWorkspace, state) => {
        const storage = state.storage as unknown as ImportStorage;
        const first = await importWorkspace({
          name,
          bucket: env.BACKUPS as unknown as ImportBucket,
          fs: instance.workspace.fs,
          storage,
          now: () => 1_700_000_000_000,
        });
        const a = await instance.workspace.fs.readFile(
          '/workspace/notes/a.txt',
          'utf8'
        );
        const b = await instance.workspace.fs.readFile(
          '/workspace/b.txt',
          'utf8'
        );

        // A second pass must not touch fs again: the `imported:` marker, not
        // the caller's memory, is what makes it run once.
        let writes = 0;
        const counting: ImportFs = {
          mkdir: (path, options) => instance.workspace.fs.mkdir(path, options),
          writeFile: async (path, content) => {
            writes += 1;
            await instance.workspace.fs.writeFile(path, content);
          },
        };
        const second = await importWorkspace({
          name,
          bucket: env.BACKUPS as unknown as ImportBucket,
          fs: counting,
          storage,
          now: () => 1_700_000_000_001,
        });

        return {
          first,
          second,
          a,
          b,
          writes,
          marker: await storage.get<number>(`imported:${name}`),
          watermark: await storage.get(`restore:${name}`),
        };
      }
    );

    expect(outcome.first.reason).toBe('imported');
    expect(outcome.first.files).toBe(2);
    expect(outcome.first.bytes).toBe(nested.byteLength + flat.byteLength);
    expect(outcome.a).toBe('hello');
    expect(outcome.b).toBe('hi');
    // Idempotent: the second call short-circuits on the marker.
    expect(outcome.second.reason).toBe('already-imported');
    expect(outcome.writes).toBe(0);
    expect(outcome.marker).toBe(1_700_000_000_000);
    // A finished import leaves no resume point behind.
    expect(outcome.watermark).toBeUndefined();
  });

  it('honours the file cap and still records the migration', async () => {
    const name = 'user-import-2:1';
    const declared = MAX_FILE_BYTES + 1024;

    await env.BACKUPS.put(
      manifestKey(name),
      JSON.stringify({
        version: 1,
        savedAt: '2026-01-02T03:04:05.000Z',
        files: [{ path: 'huge.bin', size: declared }],
      })
    );
    // Deliberately tiny: the manifest's claim is what the import must not trust
    // beyond the cap, and no download should be needed to refuse it.
    await env.BACKUPS.put(workspaceKey(name, 'huge.bin'), 'x');

    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    const outcome = await runInDurableObject(
      stub,
      async (instance: ConversationWorkspace, state) => {
        const result = await importWorkspace({
          name,
          bucket: env.BACKUPS as unknown as ImportBucket,
          fs: instance.workspace.fs,
          storage: state.storage as unknown as ImportStorage,
        });
        const present = await instance.workspace.fs
          .stat('/workspace/huge.bin')
          .then(() => true)
          .catch(() => false);
        return { result, present };
      }
    );

    expect(outcome.result.files).toBe(0);
    expect(outcome.result.skipped.join(' ')).toContain('file cap');
    expect(outcome.present).toBe(false);
    expect(outcome.result.reason).toBe('nothing-to-import');
  });

  it('treats a conversation with no manifest as an empty workspace, not an error', async () => {
    const name = 'user-import-3:1';
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    const outcome = await runInDurableObject(
      stub,
      async (instance: ConversationWorkspace, state) => {
        const result = await importWorkspace({
          name,
          bucket: env.BACKUPS as unknown as ImportBucket,
          fs: instance.workspace.fs,
          storage: state.storage as unknown as ImportStorage,
        });
        return {
          result,
          marker: await state.storage.get(`imported:${name}`),
        };
      }
    );

    expect(outcome.result.reason).toBe('no-manifest');
    expect(outcome.result.files).toBe(0);
    // No marker: a backup that appears later is still importable.
    expect(outcome.marker).toBeUndefined();
  });
});

describe('exporting the workspace into the R2 backup', () => {
  it('adds a SQLite-only path without overwriting a container path', async () => {
    const name = 'user-export-1:1';
    const savedAt = '2026-01-02T03:04:05.000Z';
    const containerBody = 'container copy';

    // What `Sandbox.syncUp` writes: the container's manifest and a body. The
    // `legacy.txt` entry is not in the workspace at all — the export has to keep
    // it, never rewrite the manifest down to what this pass happened to see.
    await env.BACKUPS.put(
      manifestKey(name),
      JSON.stringify({
        version: 1,
        savedAt,
        files: [
          { path: 'container.txt', size: containerBody.length },
          { path: 'legacy.txt', size: 6 },
        ],
      })
    );
    await env.BACKUPS.put(workspaceKey(name, 'container.txt'), containerBody);
    await env.BACKUPS.put(workspaceKey(name, 'legacy.txt'), 'legacy');

    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    const outcome = await runInDurableObject(
      stub,
      async (instance: ConversationWorkspace, state) => {
        await instance.workspace.fs.mkdir('/workspace', { recursive: true });
        // The workspace has its own, older copy of the container's path.
        await instance.workspace.fs.writeFile(
          '/workspace/container.txt',
          'workspace copy'
        );
        await instance.workspace.fs.writeFile(
          '/workspace/sqlite-only.txt',
          'sqlite only'
        );

        const result = await exportWorkspace({
          name,
          bucket: env.BACKUPS as unknown as ExportBucket,
          fs: instance.workspace.fs,
          storage: state.storage as unknown as ExportStorage,
          now: () => 1_700_000_000_000,
        });

        const manifestObject = await env.BACKUPS.get(manifestKey(name));
        const manifest = JSON.parse(await manifestObject!.text()) as {
          savedAt: string;
          files: Array<{ path: string; size: number }>;
        };
        const storedContainerObject = await env.BACKUPS.get(
          workspaceKey(name, 'container.txt')
        );
        const storedSqliteObject = await env.BACKUPS.get(
          workspaceKey(name, 'sqlite-only.txt')
        );
        const storedContainer = await storedContainerObject!.text();
        const storedSqlite = await storedSqliteObject!.text();

        return {
          result,
          manifest,
          storedContainer,
          storedSqlite,
          marker: await state.storage.get<number>(`exported:${name}`),
        };
      }
    );

    expect(outcome.result.files).toBe(1);
    expect(outcome.result.bytes).toBe('sqlite only'.length);
    expect(outcome.result.manifestFiles).toBe(3);
    expect(outcome.manifest.files.map((file) => file.path)).toEqual([
      'container.txt',
      'legacy.txt',
      'sqlite-only.txt',
    ]);
    // The container walk's timestamp survives: only a container file is
    // re-uploaded by `syncUp`, and re-stamping would misdate the old copies.
    expect(outcome.manifest.savedAt).toBe(savedAt);
    expect(outcome.storedContainer).toBe('container copy');
    expect(outcome.storedSqlite).toBe('sqlite only');
    expect(outcome.marker).toBe(1_700_000_000_000);
  });
});

describe('importing on the first flagged submit', () => {
  /** The sandbox surface `submit` reaches before the run; no container here. */
  interface SandboxFake {
    syncDowns: string[];
    syncDown(sessionId: string): Promise<{ files: number; bytes: number }>;
    workspaceBytes(sessionId: string): Promise<number>;
  }

  /** The parts of `AgentSession.submit` this suite drives directly. */
  interface SubmitSeams {
    harness: {
      messages(options?: { session?: string }): Promise<unknown[]>;
      submit(
        text: string,
        options: { session?: string; operationId?: string }
      ): Promise<{ accepted: boolean; operationId: string }>;
    };
    sandboxFor(sessionId: string): SandboxFake;
    settleWhenDone(...args: unknown[]): Promise<void>;
  }

  function seams(instance: AgentSession): SubmitSeams {
    return instance as unknown as SubmitSeams;
  }

  function quietSandbox(): SandboxFake {
    const syncDowns: string[] = [];
    return {
      syncDowns,
      syncDown: async (sessionId) => {
        syncDowns.push(sessionId);
        return { files: 0, bytes: 0 };
      },
      workspaceBytes: async () => 0,
    };
  }

  /** The R2 bucket, with a counter on one key's `get`. */
  function spyBucket(
    real: R2Bucket,
    key: string,
    reads: { count: number }
  ): ImportBucket {
    const spy: ImportBucket & {
      put(name: string, value: string | Uint8Array): Promise<unknown>;
    } = {
      async get(name: string) {
        if (name === key) reads.count += 1;
        const object = await real.get(name);
        if (!object) return null;
        return {
          text: () => object.text(),
          arrayBuffer: () => object.arrayBuffer(),
        };
      },
      // The recovery export writes through the same binding, so the spy has to
      // forward `put` or it would fail the pass it is watching.
      put: (name: string, value: string | Uint8Array) => real.put(name, value),
    };
    return spy;
  }

  async function workspaceText(name: string): Promise<string | null> {
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(`ws:${name}`));
    const handle = await stub.__getWorkspaceStub();
    try {
      // `statOrNull` answers absence without rejecting; a rejected `readFile`
      // on the stub surfaces as an uncaught exception in the pool.
      if (!(await handle.fs.statOrNull('/workspace/notes.txt'))) return null;
      return await handle.fs.readFile('/workspace/notes.txt', 'utf8');
    } finally {
      handle[Symbol.dispose]();
    }
  }

  /**
   * `submit` with the run-facing edges stubbed. The import, the gate and the
   * session storage are real; `settleWhenDone` is not this suite's subject.
   */
  async function submitFor(
    instance: AgentSession,
    test: { sessionId: string; operationId: string; computer?: boolean }
  ): Promise<{ sandbox: SandboxFake }> {
    const seam = seams(instance);
    const sandbox = quietSandbox();
    seam.harness.messages = async () => [];
    seam.harness.submit = async () => ({
      accepted: true,
      operationId: test.operationId,
    });
    seam.sandboxFor = () => sandbox;
    seam.settleWhenDone = async () => {};

    await instance.submit({
      sessionId: test.sessionId,
      text: 'hello',
      operationId: test.operationId,
      ...(test.computer === undefined ? {} : { computer: test.computer }),
    });

    return { sandbox };
  }

  it('imports the backup once on the first flagged run, and never again', async () => {
    const userId = 'user-submit-import';
    const name = `${userId}:1`;
    const savedAt = '2026-01-02T03:04:05.000Z';
    const body = 'hello';
    await env.BACKUPS.put(
      manifestKey(name),
      JSON.stringify({
        version: 1,
        savedAt,
        files: [{ path: 'notes.txt', size: body.length }],
      })
    );
    await env.BACKUPS.put(workspaceKey(name, 'notes.txt'), body);

    const stub = env.SESSION.get(env.SESSION.idFromName(userId));
    const result = await runInDurableObject(stub, async (instance, state) => {
      const reads = { count: 0 };
      Object.defineProperty(instance, 'env', {
        configurable: true,
        value: {
          ...(instance.env as unknown as Record<string, unknown>),
          WORKSPACE: env.WORKSPACE,
          BACKUPS: spyBucket(env.BACKUPS, manifestKey(name), reads),
        },
      });

      const first = await submitFor(instance, {
        sessionId: '1',
        operationId: 'op-import-1',
        computer: true,
      });
      const imported = await workspaceText(name);
      const firstMarker = await state.storage.get<number>(importedKey(name));
      const firstReads = reads.count;
      // The marker is checked before the bucket, so a second run costs no R2
      // read for the import itself. It does read the manifest once more: the
      // first turn's settle was stubbed out, so its `export-pending:` marker is
      // still owed and this submit's recovery export drains it.
      const second = await submitFor(instance, {
        sessionId: '1',
        operationId: 'op-import-2',
        computer: true,
      });
      const secondReads = reads.count - firstReads;

      return {
        firstReads,
        secondReads,
        imported,
        firstMarker,
        secondMarker: await state.storage.get<number>(importedKey(name)),
        firstSyncDowns: first.sandbox.syncDowns,
        secondSyncDowns: second.sandbox.syncDowns,
      };
    });

    // One manifest read per phase: the import of the first flagged run, then the
    // recovery export of the turn that never settled (not a second import).
    expect(result.firstReads).toBe(1);
    expect(result.secondReads).toBe(1);
    expect(result.imported).toBe(body);
    expect(result.firstMarker).toEqual(expect.any(Number));
    // `imported:<name>` survives the second prompt: the pass is once-only.
    expect(result.secondMarker).toBe(result.firstMarker);
    // The restore still runs on every prompt; the import adds no second copy.
    expect(result.firstSyncDowns).toEqual([name]);
    expect(result.secondSyncDowns).toEqual([name]);
  });

  it('does not read the manifest or write the workspace for an unflagged run', async () => {
    const userId = 'user-submit-unflagged';
    const name = `${userId}:1`;
    await env.BACKUPS.put(
      manifestKey(name),
      JSON.stringify({
        version: 1,
        savedAt: '2026-01-02T03:04:05.000Z',
        files: [{ path: 'notes.txt', size: 5 }],
      })
    );
    await env.BACKUPS.put(workspaceKey(name, 'notes.txt'), 'hello');

    const stub = env.SESSION.get(env.SESSION.idFromName(userId));
    const result = await runInDurableObject(stub, async (instance, state) => {
      const reads = { count: 0 };
      Object.defineProperty(instance, 'env', {
        configurable: true,
        value: {
          ...(instance.env as unknown as Record<string, unknown>),
          WORKSPACE: env.WORKSPACE,
          BACKUPS: spyBucket(env.BACKUPS, manifestKey(name), reads),
        },
      });

      const run = await submitFor(instance, {
        sessionId: '1',
        operationId: 'op-unflagged-1',
      });
      return {
        reads: reads.count,
        marker: await state.storage.get<number>(importedKey(name)),
        imported: await workspaceText(name),
        syncDowns: run.sandbox.syncDowns,
      };
    });

    // The flag-off path makes exactly today's calls: one `syncDown`, no R2
    // manifest read, no workspace write, no marker.
    expect(result.reads).toBe(0);
    expect(result.marker).toBeUndefined();
    expect(result.imported).toBeNull();
    expect(result.syncDowns).toEqual([name]);
  });
});

describe('purging a workspace', () => {
  it('disposes the workspace before the wipe, not after it', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-purge-ws-1'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put('deleted:7', Date.now());
      await state.storage.put('settled-op:abc', Date.now());

      const seam = instance as unknown as {
        workspaceObjectFor(sessionId: string): {
          dispose(): Promise<void>;
        } | null;
      };
      const order: string[] = [];
      seam.workspaceObjectFor = () => ({
        dispose: async () => {
          // The storage still holding the ids is what the workspace teardown
          // must not outlive: after `deleteAll()` there is no name to retry.
          const remaining = (await state.storage.list()).size;
          order.push(
            remaining > 0 ? 'workspace-before-wipe' : 'workspace-after-wipe'
          );
        },
      });

      const purged = await instance.purge();
      return { purged, order, size: (await state.storage.list()).size };
    });

    expect(result.order).toEqual(['workspace-before-wipe']);
    expect(result.purged).toEqual({ conversations: 1 });
    expect(result.size).toBe(0);
  });

  it('aborts the wipe when the workspace cannot be disposed', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-purge-ws-2'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put('deleted:7', Date.now());
      await state.storage.put('settled-op:abc', Date.now());

      const seam = instance as unknown as {
        workspaceObjectFor(sessionId: string): {
          dispose(): Promise<void>;
        } | null;
      };
      seam.workspaceObjectFor = () => ({
        dispose: async () => {
          throw new Error('workspace object is unreachable');
        },
      });

      const refused = await instance.purge();
      const kept = [...(await state.storage.list()).keys()].sort();

      // A retry, once the object can be reached, still knows every id: that is
      // the reason the failed attempt must not wipe.
      seam.workspaceObjectFor = () => ({ dispose: async () => {} });
      const retried = await instance.purge();
      const after = (await state.storage.list()).size;
      return { refused, kept, retried, after };
    });

    expect(result.refused).toBe(false);
    expect(result.kept).toContain('deleted:7');
    expect(result.kept).toContain('settled-op:abc');
    expect(result.retried).toEqual({ conversations: 1 });
    expect(result.after).toBe(0);
  });

  it('erases the real workspace files before reporting the purge done', async () => {
    const userId = 'user-purge-ws-real';
    const stub = env.SESSION.get(env.SESSION.idFromName(userId));

    const sessionId = await runInDurableObject(
      stub,
      async (instance, state) => {
        const created = await instance.create();
        // The marker the first flagged turn writes: purge reads it to know a
        // workspace exists even when the live flag is off.
        await state.storage.put(`workspace-used:${userId}:${created.id}`, {
          sessionId: created.id,
          at: Date.now(),
        });
        return created.id;
      }
    );

    const workspaceStub = env.WORKSPACE.get(
      env.WORKSPACE.idFromName(`ws:${userId}:${sessionId}`)
    );
    await seedWorkspace(`${userId}:${sessionId}`, {
      'secret.txt': 'erase me',
    });

    const purged = await runInDurableObject(stub, (instance) =>
      instance.purge()
    );
    // A fresh handle over the same storage: the purge erased the bytes, not just
    // the names that addressed them. This is the assertion the old
    // "dispose was skipped" path fails.
    const stats = await runInDurableObject(
      workspaceStub,
      async (instance: ConversationWorkspace) => instance.stats()
    );

    expect(purged).not.toBe(false);
    expect(stats).toEqual({ bytes: 0, files: 0 });
  });

  it('refuses the wipe when a used workspace has no binding', async () => {
    const userId = 'user-purge-ws-missing';
    const stub = env.SESSION.get(env.SESSION.idFromName(userId));

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const created = await instance.create();
      await state.storage.put(`workspace-used:${userId}:${created.id}`, {
        sessionId: created.id,
        at: Date.now(),
      });
      const env = instance.env as unknown as Record<string, unknown>;
      // What a rollback or a half-deployed Worker looks like: the marker is
      // still on disk, the binding is not.
      Object.defineProperty(instance, 'env', {
        configurable: true,
        value: { ...env, WORKSPACE: undefined },
      });

      const refused = await instance.purge();
      const kept = [...(await state.storage.list()).keys()].sort();

      // Once the binding is back, the same purge retries from the names that
      // survived — the point of refusing instead of wiping.
      Object.defineProperty(instance, 'env', {
        configurable: true,
        value: { ...env, WORKSPACE: env.WORKSPACE },
      });
      const retried = await instance.purge();
      return {
        created,
        refused,
        kept,
        retried,
        after: (await state.storage.list()).size,
      };
    });

    expect(outcome.refused).toBe(false);
    // No `deleteAll`: the used marker, the purge fence and the transcript keys
    // are all still there to retry from.
    expect(outcome.kept).toContain(
      `workspace-used:${userId}:${outcome.created.id}`
    );
    expect(outcome.kept).toContain(`purging:${outcome.created.id}`);
    expect(outcome.retried).not.toBe(false);
    expect(outcome.after).toBe(0);
  });

  it('keeps a removal pending while the used workspace is unreachable', async () => {
    const userId = 'user-removal-ws-missing';
    const stub = env.SESSION.get(env.SESSION.idFromName(userId));

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const created = await instance.create();
      await state.storage.put(`workspace-used:${userId}:${created.id}`, {
        sessionId: created.id,
        at: Date.now(),
      });
      const env = instance.env as unknown as Record<string, unknown>;
      Object.defineProperty(instance, 'env', {
        configurable: true,
        value: { ...env, WORKSPACE: undefined },
      });

      const removed = await instance.remove(created.id);
      const deleting = {
        pending: await state.storage.get(`purge-pending:${created.id}`),
        tombstone: await state.storage.get<number>(`deleted:${created.id}`),
        read: await refusal(instance.messages(created.id)),
      };

      // Startup retries the teardown; without the binding it must refuse again
      // and leave the intent for the next activation.
      await instance.onStart();
      const stillPending = await state.storage.get(
        `purge-pending:${created.id}`
      );

      Object.defineProperty(instance, 'env', {
        configurable: true,
        value: { ...env, WORKSPACE: env.WORKSPACE },
      });
      await instance.onStart();
      return {
        created,
        removed,
        deleting,
        stillPending,
        gone: await state.storage.get(`purge-pending:${created.id}`),
      };
    });

    expect(outcome.removed).toBe(true);
    // Deleting: off the list, but the teardown is owed and the name survives.
    expect(outcome.deleting.pending).toBeDefined();
    expect(typeof outcome.deleting.tombstone).toBe('number');
    expect(outcome.deleting.read).toBe('ArchivedConversationError');
    expect(outcome.stillPending).toBeDefined();
    // Gone only once the workspace could actually be erased.
    expect(outcome.gone).toBeUndefined();
  });

  it('refuses a prompt while a purge is in flight', async () => {
    const userId = 'user-purge-fence';
    const stub = env.SESSION.get(env.SESSION.idFromName(userId));

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const created = await instance.create();
      // What `purge()` writes before it touches a workspace: from here on a
      // prompt must not restore one, or it would recreate the files the wipe is
      // in the middle of erasing.
      await state.storage.put(`purging:${created.id}`, Date.now());

      const seam = instance as unknown as {
        harness: {
          messages(): Promise<unknown[]>;
          submit(): Promise<{ accepted: boolean; operationId: string }>;
        };
        sandboxFor(sessionId: string): {
          syncDown(
            sessionId: string
          ): Promise<{ files: number; bytes: number }>;
          workspaceBytes(sessionId: string): Promise<number>;
        };
        settleWhenDone(...args: unknown[]): Promise<void>;
      };
      let admitted = 0;
      const syncDowns: string[] = [];
      seam.harness.messages = async () => [];
      seam.harness.submit = async () => {
        admitted += 1;
        return { accepted: true, operationId: 'op-fence' };
      };
      seam.sandboxFor = () => ({
        syncDown: async (sessionId: string) => {
          syncDowns.push(sessionId);
          return { files: 0, bytes: 0 };
        },
        workspaceBytes: async () => 0,
      });
      seam.settleWhenDone = async () => {};

      const refused = await refusal(
        instance.submit({
          sessionId: created.id,
          text: 'hi',
          operationId: 'op-fence',
          computer: true,
        })
      );
      return {
        refused,
        admitted,
        syncDowns,
        tombstone: await state.storage.get<number>(`purging:${created.id}`),
      };
    });

    // The same gate an archived conversation gets, checked under the
    // conversation chain: no restore, no admission, the tombstone stays.
    expect(outcome.refused).toBe('ArchivedConversationError');
    expect(outcome.admitted).toBe(0);
    expect(outcome.syncDowns).toEqual([]);
    expect(typeof outcome.tombstone).toBe('number');
  });
});

// The rollback export at settle and in recovery.
//
// `docs/COMPUTER_PLAN.md` §3 makes the export the flag's reverse gear: every
// flagged turn's files have to reach R2, and an operator needs proof it
// happened. These tests drive `settleWhenDone` and `onStart` against real
// storage and a real bucket, so deleting the export call from
// `agent-session.ts` fails them (they are the sabotage check for that path).
describe('the rollback export', () => {
  /** The sandbox surface `settleWhenDone` reaches, without a container. */
  function quietSandbox() {
    const copies: string[] = [];
    return {
      copies,
      workspaceBytes: async () => 0,
      syncUp: async (sessionId: string) => {
        copies.push(sessionId);
        return { files: 0, bytes: 0, skipped: [] };
      },
      syncDown: async () => ({ files: 0, bytes: 0 }),
      removeBackup: async () => {},
    };
  }

  /** The parts of `settleWhenDone` this suite drives directly. */
  interface SettleSeams {
    harness: {
      messages(options?: { session?: string }): Promise<unknown[]>;
      session(id?: string): {
        wait(operationId: string): Promise<{ status: string }>;
      };
    };
    sandboxFor(sessionId: string): ReturnType<typeof quietSandbox>;
    settleWhenDone(
      sessionId: string,
      operationId: string,
      reserved: number,
      options?: { recovering?: boolean }
    ): Promise<void>;
    exportAfterSettle(sessionId: string): Promise<void>;
    withConversation<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  }

  function settles(instance: AgentSession): SettleSeams {
    return instance as unknown as SettleSeams;
  }

  function settleStubs(seam: SettleSeams): void {
    seam.harness.session = () => ({
      wait: async () => ({ status: 'done' }),
    });
    seam.harness.messages = async () => [];
    seam.sandboxFor = () => quietSandbox();
  }

  it('exports a settled turn whose flag is already off, and stamps it', async () => {
    const userId = 'user-settle-export';
    const sessionId = '1';
    const name = `${userId}:${sessionId}`;
    await seedWorkspace(name, { 'notes.txt': 'from the sqlite workspace' });

    const stub = env.SESSION.get(env.SESSION.idFromName(userId));
    const result = await runInDurableObject(stub, async (instance, state) => {
      // Used once, flagged then. The live gate on this instance is off — the
      // export must follow the marker, not the flag.
      await state.storage.put(`workspace-used:${name}`, {
        sessionId,
        at: Date.now(),
      });
      const seam = settles(instance);
      settleStubs(seam);
      await seam.settleWhenDone(sessionId, 'op-export-clean', 0);
      return {
        marker: await state.storage.get<number>(`exported:${name}`),
        pending: await state.storage.get(`export-pending:${name}`),
      };
    });

    const manifest = await readJson<{
      files: Array<{ path: string }>;
    }>(manifestKey(name));
    const proof = await readJson<ExportProof>(exportedProofKey(name));
    const body = await env.BACKUPS.get(workspaceKey(name, 'notes.txt'));
    const summary = await readJson<{ at: string }>(EXPORT_SUMMARY_KEY);

    // The SQLite-only file reached R2, and the manifest names it.
    expect(manifest?.files.map((file) => file.path)).toContain('notes.txt');
    expect(await body?.text()).toBe('from the sqlite workspace');
    // Proof: a complete pass, its timestamp, what it added and that it skipped
    // nothing — the operator-readable half.
    expect(proof?.complete).toBe(true);
    expect(proof?.files).toBe(1);
    expect(proof?.manifestFiles).toBe(1);
    expect(proof?.skipped).toEqual([]);
    expect(proof?.at).toEqual(expect.any(String));
    // The health summary only a complete pass writes.
    expect(summary?.at).toBe(proof?.at);
    // Rollback marker stamped, the owed copy cleared.
    expect(result.marker).toEqual(expect.any(Number));
    expect(result.pending).toBeUndefined();
  });

  it('recovers a turn that settled but crashed before its export, once', async () => {
    const userId = 'user-workspace-recover';
    const sessionId = '4';
    const name = `${userId}:${sessionId}`;
    await seedWorkspace(name, { 'recovered.txt': 'the crashed turn wrote me' });

    const stub = env.SESSION.get(env.SESSION.idFromName(userId));
    const result = await runInDurableObject(stub, async (instance, state) => {
      // What the crashed turn left: the workspace is used, the copy is owed,
      // and no settle ran.
      await state.storage.put(`workspace-used:${name}`, {
        sessionId,
        at: Date.now(),
      });
      await state.storage.put(`export-pending:${name}`, {
        sessionId,
        at: Date.now(),
      });

      const env = instance.env as unknown as Record<string, unknown>;
      const puts: string[] = [];
      Object.defineProperty(instance, 'env', {
        configurable: true,
        value: {
          ...env,
          WORKSPACE: env.WORKSPACE,
          BACKUPS: {
            get: (key: string) =>
              env.BACKUPS && (env.BACKUPS as R2Bucket).get(key),
            put: async (key: string, value: string | Uint8Array) => {
              puts.push(key);
              return (env.BACKUPS as R2Bucket).put(key, value);
            },
          },
        },
      });

      // Startup is the recovery path: the drainer's `onStart` settles a lost
      // operation, and the object's own `onStart` drains the owed export.
      await instance.onStart();
      const firstPuts = [...puts];
      const afterFirst = {
        pending: await state.storage.get(`export-pending:${name}`),
        marker: await state.storage.get<number>(`exported:${name}`),
      };
      // A second activation owes nothing: the marker was the whole record.
      await instance.onStart();
      return {
        firstPuts,
        secondPuts: puts.slice(firstPuts.length),
        afterFirst,
      };
    });

    expect(result.firstPuts).toContain(workspaceKey(name, 'recovered.txt'));
    expect(result.firstPuts).toContain(manifestKey(name));
    expect(result.firstPuts).toContain(exportedProofKey(name));
    expect(result.afterFirst.marker).toEqual(expect.any(Number));
    expect(result.afterFirst.pending).toBeUndefined();
    expect(result.secondPuts).toEqual([]);

    const body = await env.BACKUPS.get(workspaceKey(name, 'recovered.txt'));
    expect(await body?.text()).toBe('the crashed turn wrote me');
  });

  it('leaves a partial pass owed and unstamped, and says so in the proof', async () => {
    const userId = 'user-settle-partial';
    const sessionId = '2';
    const name = `${userId}:${sessionId}`;
    // `node_modules` is skipped by design, so the walk cannot copy everything:
    // exactly the partial pass that must not claim the union is current.
    await seedWorkspace(name, {
      'keep.txt': 'kept',
      'node_modules/pkg/index.js': 'built, not backed up',
    });
    const summaryBefore = await env.BACKUPS.get(EXPORT_SUMMARY_KEY);

    const stub = env.SESSION.get(env.SESSION.idFromName(userId));
    const result = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put(`workspace-used:${name}`, {
        sessionId,
        at: Date.now(),
      });
      const seam = settles(instance);
      settleStubs(seam);
      await seam.settleWhenDone(sessionId, 'op-export-partial', 0);
      return {
        marker: await state.storage.get(`exported:${name}`),
        pending: await state.storage.get(`export-pending:${name}`),
      };
    });

    const proof = await readJson<ExportProof>(exportedProofKey(name));
    // The retry marker survives, and nothing claims the copy is current.
    expect(result.pending).toBeDefined();
    expect(result.marker).toBeUndefined();
    // The proof records the pass honestly: it added what it could and names the
    // path it skipped.
    expect(proof?.complete).toBe(false);
    expect(proof?.files).toBe(1);
    expect(proof?.skipped.join(' ')).toContain('node_modules');
    // A partial pass must not overwrite the last complete pass's summary.
    const summaryAfter = await env.BACKUPS.get(EXPORT_SUMMARY_KEY);
    expect(summaryAfter ? await summaryAfter.text() : null).toBe(
      summaryBefore ? await summaryBefore.text() : null
    );
  });

  it('runs the export inside the conversation chain', async () => {
    const userId = 'user-settle-export-lock';
    const sessionId = '9';
    const name = `${userId}:${sessionId}`;
    await seedWorkspace(name, { 'locked.txt': 'chain first' });

    const stub = env.SESSION.get(env.SESSION.idFromName(userId));
    const result = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put(`workspace-used:${name}`, {
        sessionId,
        at: Date.now(),
      });
      const seam = settles(instance);
      settleStubs(seam);

      // Record every chain entry a settle takes. The settlement and the export
      // are two entries on the same conversation: if the export block is moved
      // outside `withConversation`, only one appears and the manifest's
      // read-merge (CAN-WAIT race) is unprotected.
      const ids: string[] = [];
      const real = seam.withConversation.bind(instance);
      seam.withConversation = <T>(id: string, fn: () => Promise<T>) => {
        ids.push(id);
        return real(id, fn);
      };

      await seam.settleWhenDone(sessionId, 'op-export-lock', 0);
      return {
        ids,
        marker: await state.storage.get<number>(`exported:${name}`),
      };
    });

    expect(result.ids).toEqual([sessionId, sessionId]);
    expect(result.marker).toEqual(expect.any(Number));
  });
});
