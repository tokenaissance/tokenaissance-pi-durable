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
  exportWorkspace,
  type ExportBucket,
  type ExportStorage,
} from '@/core/agent-runtime/workspace-export';
import {
  importWorkspace,
  type ImportBucket,
  type ImportFs,
  type ImportStorage,
} from '@/core/agent-runtime/workspace-import';

const encoder = new TextEncoder();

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
});
