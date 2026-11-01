// Removal against a real Durable Object and a real R2 bucket.
//
// The unit test proves the order of the injected steps; this proves the wiring: the marker
// lands in Durable Object storage, the R2 prefix is deleted through the Sandbox object, and
// a `dispose()` that cannot reach a container does not fail the removal.
//
// The prefix is `<userId>:<conversationId>` because pi counts conversations per user: every
// user has a conversation "1", so the bare id named every user's first conversation at once.
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

/** The sandbox surface a removal reaches, without a container. */
interface SandboxFake {
  removeBackup(): Promise<void>;
  dispose(): Promise<void>;
}

/** One job as `onStart` pushes it; the lifecycle queue fills the rest in. */
interface MaintenanceJobPush {
  id?: string;
  fn: string;
  time: number;
  payload?: unknown;
}

/**
 * The parts a worker test drives directly.
 *
 * `sandboxFor`, `onStart`, `onJob` and `lifecycle` are not on the public gateway:
 * production reaches them through `remove` and the Lifecycle's startup pass.
 * Casting is the price of pinning the failure behaviour without a container.
 */
interface RemovalSeams {
  sandboxFor(sessionId: string): SandboxFake;
  onStart(): Promise<void>;
  onJob(context: { job: { fn: string; payload?: unknown } }): Promise<void>;
  lifecycle: {
    jobs: { push(options: MaintenanceJobPush): Promise<unknown> };
  };
}

/** An outcome that must be a refusal, without serving a stream or a transcript. */
async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    const value = await work;
    // A served stream would leave the host listener open; close it before failing.
    if (value instanceof ReadableStream) await value.cancel();
    return 'served';
  } catch (error) {
    return error instanceof Error ? error.name : String(error);
  }
}

describe('removing a conversation', () => {
  it('marks it deleted and deletes its R2 prefix, even when dispose fails', async () => {
    const userId = 'user-removal-1';
    const sessionId = 'conversation-1';
    const prefix = `workspaces/${userId}:${sessionId}/`;

    // A backup that a restore would otherwise bring back.
    await env.BACKUPS.put(`${prefix}manifest.json`, '{"version":1}');
    await env.BACKUPS.put(`${prefix}notes/state.txt`, 'kept');

    const stub = env.SESSION.get(env.SESSION.idFromName(userId));
    const removed = await runInDurableObject(stub, async (instance, state) => {
      const result = await instance.remove(sessionId);
      const marker = await state.storage.get<number>(`deleted:${sessionId}`);
      return { result, marker };
    });

    expect(removed.result).toBe(true);
    expect(typeof removed.marker).toBe('number');

    // The prefix is gone; nothing was left for a later syncDown to restore.
    expect(await env.BACKUPS.get(`${prefix}manifest.json`)).toBeNull();
    expect(await env.BACKUPS.get(`${prefix}notes/state.txt`)).toBeNull();
  });

  it('leaves another user with the same conversation id alone', async () => {
    // The regression this pins: both users have a conversation "1", and the prefix used
    // to be `workspaces/1/`, so removing one user's backup deleted the other's work.
    const sessionId = 'conversation-1';
    const other = `workspaces/user-removal-3:${sessionId}/`;
    await env.BACKUPS.put(`${other}manifest.json`, '{"version":1}');

    const stub = env.SESSION.get(env.SESSION.idFromName('user-removal-2'));
    await runInDurableObject(stub, async (instance) => {
      await instance.remove(sessionId);
    });

    expect(await env.BACKUPS.get(`${other}manifest.json`)).not.toBeNull();
  });

  it('refuses every read and mutation on an archived conversation', async () => {
    const userId = 'user-removal-4';
    const stub = env.SESSION.get(env.SESSION.idFromName(userId));

    const reads = await runInDurableObject(stub, async (instance) => {
      // A real conversation: an id pi never opened fails for an unrelated reason,
      // and the regression is that pi still serves the transcript of a removed one.
      const created = await instance.create();
      await instance.remove(created.id);
      return {
        messages: await refusal(instance.messages(created.id)),
        // A viewer reconnecting after a removal must not get a snapshot of the
        // transcript it just deleted; the stream is refused at the door.
        watch: await refusal(instance.watch(created.id)),
        pending: await refusal(instance.pending(created.id)),
        // The two mutations that used to skip the tombstone (N2): reset rebases
        // the settlement watermark and setModel reopens pi's session.
        reset: await refusal(instance.reset(created.id)),
        setModel: await refusal(
          instance.setModel(created.id, { provider: 'test', id: 'test' })
        ),
      };
    });

    expect(reads).toEqual({
      messages: 'ArchivedConversationError',
      watch: 'ArchivedConversationError',
      pending: 'ArchivedConversationError',
      reset: 'ArchivedConversationError',
      setModel: 'ArchivedConversationError',
    });
  });

  it('keeps a failed purge pending, then finishes it from the queued job', async () => {
    const userId = 'user-removal-5';
    const sessionId = 'conversation-retry';
    const prefix = `workspaces/${userId}:${sessionId}/`;
    // The file the failed R2 delete was supposed to remove.
    await env.BACKUPS.put(`${prefix}notes.txt`, 'must not survive');

    const stub = env.SESSION.get(env.SESSION.idFromName(userId));
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const seams = instance as unknown as RemovalSeams;
      const real = seams.sandboxFor;
      const pushes: MaintenanceJobPush[] = [];
      seams.lifecycle = {
        jobs: {
          push: async (options: MaintenanceJobPush) => {
            pushes.push(options);
            return options;
          },
        },
      } as unknown as RemovalSeams['lifecycle'];
      let attempts = 0;
      seams.sandboxFor = (id) => {
        const sandbox = real(id);
        return {
          removeBackup: async () => {
            attempts += 1;
            // The first teardown loses R2. The intent must survive that.
            if (attempts === 1) throw new Error('r2 down');
            await sandbox.removeBackup();
          },
          dispose: () => sandbox.dispose(),
        };
      };

      const removed = await instance.remove(sessionId);
      const deleting = {
        pending: await state.storage.get(`purge-pending:${sessionId}`),
        tombstone: await state.storage.get<number>(`deleted:${sessionId}`),
        file: await env.BACKUPS.get(`${prefix}notes.txt`),
        read: await refusal(instance.messages(sessionId)),
      };

      // The next activation of the object runs `onStart`, which only queues the
      // teardown; the alarm's dispatch is what finishes it.
      await seams.onStart();
      const queued = {
        pending: await state.storage.get(`purge-pending:${sessionId}`),
        pushes: [...pushes],
      };
      await seams.onJob({ job: { fn: 'purge', payload: { sessionId } } });
      const gone = {
        pending: await state.storage.get(`purge-pending:${sessionId}`),
        tombstone: await state.storage.get<number>(`deleted:${sessionId}`),
        file: await env.BACKUPS.get(`${prefix}notes.txt`),
      };
      return { removed, deleting, queued, gone, attempts };
    });

    expect(outcome.removed).toBe(true);
    // Deleting: off the list, but the failed purge is still owed.
    expect(outcome.attempts).toBe(2);
    expect(outcome.deleting.pending).toBeDefined();
    expect(typeof outcome.deleting.tombstone).toBe('number');
    expect(outcome.deleting.file).not.toBeNull();
    expect(outcome.deleting.read).toBe('ArchivedConversationError');
    // Starting did not purge: it queued one deterministic job and left the intent.
    expect(outcome.queued.pushes).toMatchObject([
      { id: `purge:${sessionId}`, fn: 'purge', payload: { sessionId } },
    ]);
    expect(outcome.queued.pending).toBeDefined();
    // Gone: both the prefix and the container are gone, so the intent is cleared.
    expect(outcome.gone.pending).toBeUndefined();
    expect(typeof outcome.gone.tombstone).toBe('number');
    expect(outcome.gone.file).toBeNull();
  });

  it('returns promptly from onStart when R2 never answers, and keeps the intent', async () => {
    const userId = 'user-removal-7';
    const sessionId = 'conversation-slow-r2';
    const prefix = `workspaces/${userId}:${sessionId}/`;
    await env.BACKUPS.put(`${prefix}keep.txt`, 'still there');

    const stub = env.SESSION.get(env.SESSION.idFromName(userId));
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const seams = instance as unknown as RemovalSeams;
      // What a removal that died before its teardown leaves behind.
      await state.storage.put(`deleted:${sessionId}`, Date.now());
      await state.storage.put(`purge-pending:${sessionId}`, { sessionId });

      // A bucket that never answers. The old onStart awaited exactly this, under
      // `blockConcurrencyWhile`, so the start never finished.
      seams.sandboxFor = () => ({
        removeBackup: () => new Promise<void>(() => {}),
        dispose: () => new Promise<void>(() => {}),
      });
      const pushes: MaintenanceJobPush[] = [];
      seams.lifecycle = {
        jobs: {
          push: async (options: MaintenanceJobPush) => {
            pushes.push(options);
            return options;
          },
        },
      } as unknown as RemovalSeams['lifecycle'];

      const startedAt = Date.now();
      const settled = await Promise.race([
        seams.onStart().then(() => 'started' as const),
        new Promise<'hung'>((resolve) =>
          setTimeout(() => resolve('hung'), 1_000)
        ),
      ]);
      return {
        settled,
        elapsed: Date.now() - startedAt,
        pending: await state.storage.get(`purge-pending:${sessionId}`),
        tombstone: await state.storage.get<number>(`deleted:${sessionId}`),
        file: await env.BACKUPS.get(`${prefix}keep.txt`),
        pushes: [...pushes],
      };
    });

    // The regression: this raced a 1 s timeout and lost, because onStart was
    // inside R2. A start that returns is the whole point.
    expect(outcome.settled).toBe('started');
    expect(outcome.elapsed).toBeLessThan(1_000);
    // Nothing was cleared by a start that did not do the work: the retry is the
    // tombstone plus the intent, and the job is named after the conversation so
    // the next start replaces it instead of stacking a second one.
    expect(outcome.pending).toBeDefined();
    expect(typeof outcome.tombstone).toBe('number');
    expect(outcome.file).not.toBeNull();
    expect(outcome.pushes).toMatchObject([
      { id: `purge:${sessionId}`, fn: 'purge', payload: { sessionId } },
    ]);
  });

  it('purges from the queued job and clears the tombstone', async () => {
    const userId = 'user-removal-8';
    const sessionId = 'conversation-job';
    const prefix = `workspaces/${userId}:${sessionId}/`;
    await env.BACKUPS.put(`${prefix}notes/state.txt`, 'owed');
    await env.BACKUPS.put(`${prefix}manifest.json`, '{"version":1}');

    const stub = env.SESSION.get(env.SESSION.idFromName(userId));
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const seams = instance as unknown as RemovalSeams;
      await state.storage.put(`deleted:${sessionId}`, Date.now());
      await state.storage.put(`purge-pending:${sessionId}`, { sessionId });

      const real = seams.sandboxFor;
      let backups = 0;
      let disposals = 0;
      seams.sandboxFor = (id) => {
        const sandbox = real(id);
        return {
          removeBackup: async () => {
            backups += 1;
            await sandbox.removeBackup();
          },
          dispose: async () => {
            disposals += 1;
            await sandbox.dispose();
          },
        };
      };
      const pushes: MaintenanceJobPush[] = [];
      seams.lifecycle = {
        jobs: {
          push: async (options: MaintenanceJobPush) => {
            pushes.push(options);
            return options;
          },
        },
      } as unknown as RemovalSeams['lifecycle'];

      await seams.onStart();
      const queued = {
        pending: await state.storage.get(`purge-pending:${sessionId}`),
        file: await env.BACKUPS.get(`${prefix}notes/state.txt`),
      };
      await seams.onJob({ job: { fn: 'purge', payload: { sessionId } } });

      return {
        queued,
        pushes: [...pushes],
        backups,
        disposals,
        pending: await state.storage.get(`purge-pending:${sessionId}`),
        tombstone: await state.storage.get<number>(`deleted:${sessionId}`),
        notes: await env.BACKUPS.get(`${prefix}notes/state.txt`),
        manifest: await env.BACKUPS.get(`${prefix}manifest.json`),
      };
    });

    // Queued, not done: the start left the R2 work to the alarm.
    expect(outcome.queued.pending).toBeDefined();
    expect(outcome.queued.file).not.toBeNull();
    expect(outcome.pushes).toMatchObject([
      { id: `purge:${sessionId}`, fn: 'purge', payload: { sessionId } },
    ]);
    // The job did it: one teardown, prefix gone, intent cleared, tombstone kept.
    expect(outcome.backups).toBe(1);
    expect(outcome.disposals).toBe(1);
    expect(outcome.notes).toBeNull();
    expect(outcome.manifest).toBeNull();
    expect(outcome.pending).toBeUndefined();
    expect(typeof outcome.tombstone).toBe('number');
  });

  it('is idempotent: a second remove does not tear down an archived conversation again', async () => {
    const userId = 'user-removal-6';
    const sessionId = 'conversation-twice';
    const stub = env.SESSION.get(env.SESSION.idFromName(userId));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seams = instance as unknown as RemovalSeams;
      const real = seams.sandboxFor;
      let backups = 0;
      let disposals = 0;
      seams.sandboxFor = (id) => {
        const sandbox = real(id);
        return {
          removeBackup: async () => {
            backups += 1;
            await sandbox.removeBackup();
          },
          dispose: async () => {
            disposals += 1;
            await sandbox.dispose();
          },
        };
      };

      const first = await instance.remove(sessionId);
      const second = await instance.remove(sessionId);
      return {
        first,
        second,
        backups,
        disposals,
        pending: await state.storage.get(`purge-pending:${sessionId}`),
        tombstone: await state.storage.get<number>(`deleted:${sessionId}`),
      };
    });

    expect(result.first).toBe(true);
    expect(result.second).toBe(true);
    // One teardown, not two: the second call only reports the archived state.
    expect(result.backups).toBe(1);
    expect(result.disposals).toBe(1);
    expect(result.pending).toBeUndefined();
    expect(typeof result.tombstone).toBe('number');
  });
});
