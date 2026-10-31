// Settlement against a real Durable Object.
//
// The unit suite proves the arithmetic and the port; this proves the storage half
// that only a real object can show: the watermark seeded at fork, the rebase at
// reset, the durable marker that survives the gap before the intent write, and the
// `finally` that still deletes a removed conversation's backup when `syncUp` throws.
//
// The transcript is stubbed: a worker test has no model, and pi's entries are the
// only input `usageOfEntries` needs. Everything below the transcript — the
// watermark keys, the intent, the marker, the port calls — is real storage.
import type {
  LifecycleJobContext,
  LifecycleJobOutcome,
} from 'agents/lifecycle';
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type { AgentSession } from '@/core/agent-runtime/agent-session';
import type { SettleIntent, SettlePort } from '@/modules/agent/ports';

/** One assistant turn with its token usage, in the shape pi commits. */
function assistantEntry(text: string, turnTokens: number) {
  return {
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        content: [{ type: 'text', text }],
        usage: { input: turnTokens, output: 0, totalTokens: turnTokens },
        timestamp: 1_700_000_000_000,
      },
    ],
  };
}

/** The sandbox surface `settleWhenDone` reaches, without a container. */
interface SandboxFake {
  workspaceBytes(sessionId: string): Promise<number>;
  syncUp(
    sessionId: string
  ): Promise<{ files: number; bytes: number; skipped: string[] }>;
  removeBackup(sessionId: string): Promise<void>;
}

interface HarnessSeam {
  messages(options?: { session?: string }): Promise<unknown[]>;
  pending(options?: { session?: string }): Promise<{ operationId: string }[]>;
  session(id?: string): {
    wait(operationId: string): Promise<{ status: string }>;
    reset(handoff?: string): Promise<void>;
  };
  sessions: { fork(from: string): Promise<{ id: string }> };
}

/**
 * The parts a worker test drives directly.
 *
 * `settleWhenDone` and `sandboxFor` are private on purpose — production reaches
 * them through `submit`/`reset`/`fork`. A test that went through `submit` would
 * need a model; casting is the price of testing the accounting, not the model.
 */
function seams(instance: AgentSession) {
  return instance as unknown as {
    harness: HarnessSeam;
    settlePort: SettlePort;
    settleDrainer: {
      onStart(): Promise<void>;
      onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome>;
    };
    settleWhenDone(
      sessionId: string,
      operationId: string,
      reserved: number,
      options?: { recovering?: boolean }
    ): Promise<void>;
    sandboxFor(sessionId: string): SandboxFake;
  };
}

function countingPort() {
  const posts: SettleIntent[] = [];
  return {
    posts,
    port: {
      post: async (intent: SettleIntent) => {
        posts.push(intent);
        return { ok: true } as const;
      },
    } satisfies SettlePort,
  };
}

/** A sandbox that answers locally; every test here is about settlement, not files. */
function quietSandbox(overrides: Partial<SandboxFake> = {}): SandboxFake {
  return {
    workspaceBytes: async () => 0,
    syncUp: async () => ({ files: 1, bytes: 1, skipped: [] }),
    removeBackup: async () => {},
    ...overrides,
  };
}

describe('settlement watermark', () => {
  it('does not bill the history a fork inherited from its parent', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-fork'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      seam.harness.sessions = {
        fork: async () => ({ id: 'fork-1' }),
      };
      seam.harness.session = () => ({
        wait: async () => ({ status: 'done' }),
        reset: async () => {},
      });
      seam.harness.messages = async () => [
        assistantEntry('parent answer', 900),
      ];
      seam.sandboxFor = () => quietSandbox();

      // The parent already spent 900 tokens; a fork copies its transcript.
      await instance.fork('parent-1');
      const seeded = await state.storage.get<number>('settled:fork-1');

      // The fork's own turn adds 100. Only that may be charged.
      seam.harness.messages = async () => [
        assistantEntry('parent answer', 900),
        assistantEntry('fork answer', 100),
      ];
      const { posts, port } = countingPort();
      seam.settlePort = port;
      await seam.settleWhenDone('fork-1', 'op-fork-1', 0);

      return {
        seeded,
        settled: await state.storage.get<number>('settled:fork-1'),
        marker: await state.storage.get('settle-pending:op-fork-1'),
        posts,
      };
    });

    // The baseline is the inherited total, not zero and not the parent's watermark.
    expect(result.seeded).toBe(900);
    expect(result.posts.map((intent) => intent.tokens)).toEqual([100]);
    expect(result.settled).toBe(1000);
    // The marker is deleted once the intent exists.
    expect(result.marker).toBeUndefined();
  });

  it('rebases the watermark on reset, so the next run is not free', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-reset'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      await state.storage.put('settled:conv-1', 2000);
      seam.harness.session = () => ({
        wait: async () => ({ status: 'done' }),
        reset: async () => {},
      });
      seam.harness.messages = async () => [];
      seam.sandboxFor = () => quietSandbox();

      // Reset truncates the transcript: the old total describes history that is gone.
      await instance.reset('conv-1');
      const afterReset = await state.storage.get<number>('settled:conv-1');

      // The next run spends 40 tokens. Against a stale 2,000-token watermark its
      // delta would be negative and the run would cost nothing.
      seam.harness.messages = async () => [assistantEntry('fresh answer', 40)];
      const { posts, port } = countingPort();
      seam.settlePort = port;
      await seam.settleWhenDone('conv-1', 'op-after-reset', 0);

      return {
        afterReset,
        settled: await state.storage.get<number>('settled:conv-1'),
        posts,
      };
    });

    expect(result.afterReset).toBe(0);
    expect(result.posts.map((intent) => intent.tokens)).toEqual([40]);
    expect(result.settled).toBe(40);
  });

  it('serializes two settlements of one conversation', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-race'));

    const result = await runInDurableObject(stub, async (instance) => {
      const seam = seams(instance);
      seam.harness.session = () => ({
        wait: async () => ({ status: 'done' }),
        reset: async () => {},
      });
      // Both operations observe the same 100-token transcript. Without the
      // conversation chain, both read `settled: 0` and both charge 100.
      seam.harness.messages = async () => [assistantEntry('answer', 100)];
      seam.sandboxFor = () => quietSandbox();
      const { posts, port } = countingPort();
      seam.settlePort = port;

      await Promise.all([
        seam.settleWhenDone('conv-race', 'op-1', 0),
        seam.settleWhenDone('conv-race', 'op-2', 0),
      ]);
      return posts.map((intent) => intent.tokens);
    });

    expect(result).toEqual([100]);
  });
});

describe('durable settlement intent', () => {
  it('reconciles a pending marker with no intent on startup', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-recover'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      // The run ended and the isolate died before the intent write: only the
      // marker `submit` left behind is on disk.
      await state.storage.put('settle-pending:op-lost-1', {
        sessionId: 'conv-lost',
        reserved: 1,
      });
      await state.storage.put('settled:conv-lost', 500);
      seam.harness.messages = async () => [assistantEntry('lost answer', 900)];
      seam.harness.pending = async () => [];
      seam.sandboxFor = () => quietSandbox();
      const { posts, port } = countingPort();
      seam.settlePort = port;

      // Startup recovery is the drainer's lifecycle hook.
      await seam.settleDrainer.onStart();

      return {
        intent: await state.storage.get<SettleIntent>(
          'settle-intent:op-lost-1'
        ),
        marker: await state.storage.get('settle-pending:op-lost-1'),
        posts: posts.length,
      };
    });

    expect(result.intent?.tokens).toBe(400);
    expect(result.intent?.reserved).toBe(1);
    expect(result.marker).toBeUndefined();
    // Startup writes the intent and schedules it; it never posts under
    // `blockConcurrencyWhile`. The drainer's alarm does that afterwards.
    expect(result.posts).toBe(0);
  });

  it('keeps a free run free when its pending marker is recovered', async () => {
    const stub = env.SESSION.get(
      env.SESSION.idFromName('user-settle-recover-free')
    );

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      // A free prompt (an explicitly configured `0`) died before its intent
      // write. The marker carries the price decision, so the recovered intent
      // must carry it too — otherwise 900 tokens are billed for a free run.
      await state.storage.put('settle-pending:op-lost-free', {
        sessionId: 'conv-lost-free',
        reserved: 0,
        freeRun: true,
      });
      await state.storage.put('settled:conv-lost-free', 0);
      seam.harness.messages = async () => [assistantEntry('free answer', 900)];
      seam.harness.pending = async () => [];
      seam.sandboxFor = () => quietSandbox();
      seam.settlePort = countingPort().port;

      await seam.settleDrainer.onStart();

      return {
        intent: await state.storage.get<SettleIntent>(
          'settle-intent:op-lost-free'
        ),
        marker: await state.storage.get('settle-pending:op-lost-free'),
      };
    });

    expect(result.intent?.tokens).toBe(900);
    // The flag survives the marker → intent path, which is what makes
    // `planSettlement({ freeRun: true })` return a zero charge later.
    expect(result.intent?.freeRun).toBe(true);
    expect(result.marker).toBeUndefined();
  });

  it('still re-checks removeBackup when syncUp throws', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-backup'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      seam.harness.session = () => ({
        wait: async () => ({ status: 'done' }),
        reset: async () => {},
      });
      seam.harness.messages = async () => [];
      const backupsRemoved: string[] = [];
      // The marker appears only after the copy starts: the archive checks before
      // `syncUp` must miss it, and the re-check in the `finally` must see it.
      const archivedDuringCopy = { value: false };
      const realGet = state.storage.get.bind(state.storage);
      state.storage.get = (async (key: string) =>
        key === 'deleted:conv-b' && archivedDuringCopy.value
          ? Date.now()
          : realGet(key)) as typeof state.storage.get;

      seam.sandboxFor = () =>
        quietSandbox({
          workspaceBytes: async () => 12,
          // The throw is synchronous (an RPC stub that cannot even be called),
          // the shape a `.catch` on the returned promise cannot reach.
          syncUp: (() => {
            archivedDuringCopy.value = true;
            throw new Error('syncUp exploded');
          }) as unknown as SandboxFake['syncUp'],
          removeBackup: async (sessionId) => {
            backupsRemoved.push(sessionId);
          },
        });

      let failure = '';
      try {
        await seam.settleWhenDone('conv-b', 'op-b', 0);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      return { backupsRemoved, failure };
    });

    // The removal is honoured even though the backup threw, and the throw still
    // reaches the caller instead of being swallowed by the `finally`.
    expect(result.backupsRemoved).toEqual(['user-settle-backup:conv-b']);
    expect(result.failure).toBe('syncUp exploded');
  });
});

describe('settle drainer', () => {
  const intent = {
    userId: 'user-settle-drain',
    sessionId: 'conv-drain',
    operationId: 'op-drain',
    tokens: 100,
    watermark: 100,
    reserved: 0,
  } satisfies SettleIntent;

  it('keeps and reschedules a retryable failure', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-drain-1'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      await state.storage.put('settle-intent:op-drain', intent);
      seam.settlePort = {
        post: async () => ({ ok: false, retryable: true, reason: 'http 503' }),
      };

      const outcome = await seam.settleDrainer.onJob({
        job: { payload: { operationId: 'op-drain' } },
      } as unknown as LifecycleJobContext);

      return {
        intent: await state.storage.get('settle-intent:op-drain'),
        retry: await state.storage.get<{ attempts: number }>(
          'settle-retry:op-drain'
        ),
        outcome,
      };
    });

    // The charge is still owed: the intent stays and the next attempt is scheduled.
    expect(result.intent).toBeDefined();
    expect(result.retry?.attempts).toBe(1);
    expect(result.outcome).toEqual({ rescheduleAt: expect.any(Number) });
  });

  it('logs and drops a non-retryable refusal instead of retrying it', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-drain-2'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      await state.storage.put('settle-intent:op-drain', intent);
      seam.settlePort = {
        post: async () => ({ ok: false, retryable: false, reason: 'http 403' }),
      };

      const outcome = await seam.settleDrainer.onJob({
        job: { payload: { operationId: 'op-drain' } },
      } as unknown as LifecycleJobContext);

      return {
        intent: await state.storage.get('settle-intent:op-drain'),
        retry: await state.storage.get('settle-retry:op-drain'),
        outcome,
      };
    });

    // A refusal is terminal: no state, no intent, no reschedule — so neither the
    // alarm nor the next `onStart` can retry it forever.
    expect(result.intent).toBeUndefined();
    expect(result.retry).toBeUndefined();
    expect(result.outcome).toBeUndefined();
  });
});
