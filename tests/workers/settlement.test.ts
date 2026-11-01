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
import { describe, expect, it, vi } from 'vitest';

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

/** The sandbox surface `submit` and `settleWhenDone` reach, without a container. */
interface SandboxFake {
  workspaceBytes(): Promise<number>;
  syncUp(): Promise<{ files: number; bytes: number; skipped: string[] }>;
  syncDown(): Promise<{ files: number; bytes: number }>;
  removeBackup(): Promise<void>;
}

/** The transaction surface `subtreeTotalTokens` uses, without pi's SQLite. */
interface UsageTx {
  scanConversations(): Promise<{
    items: { id: number }[];
    next?: undefined;
  }>;
  doc(): Promise<{
    models: Record<string, { totalTokens: number }>;
    tools: Record<string, { totalTokens: number }>;
  }>;
}

interface HarnessSeam {
  messages(options?: { session?: string }): Promise<unknown[]>;
  pending(options?: { session?: string }): Promise<{ operationId: string }[]>;
  submit(
    text: string,
    options: { session?: string; operationId?: string }
  ): Promise<{ accepted: boolean; operationId: string }>;
  pi(): Promise<{
    commit<R>(fn: (tx: UsageTx) => Promise<R>): Promise<R>;
  }>;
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
 * them through `submit`/`reset`/`fork`. The baseline test does drive `submit`,
 * with `harness.submit` stubbed: this pool has no model, so the run is a stub
 * either way, and only `submit` can show the order of the seed and the admission.
 * The rest cast to the accounting directly.
 */
/** One job as the host pushes it into the lifecycle queue. */
interface MaintenanceJobPush {
  id?: string;
  fn: string;
  time: number;
  payload?: unknown;
}

function seams(instance: AgentSession) {
  return instance as unknown as {
    harness: HarnessSeam;
    settlePort: SettlePort;
    settleDrainer: {
      onStart(): Promise<void>;
      onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome>;
    };
    /** The host job handler `onStart` queues maintenance for. */
    onJob(context: { job: { fn: string; payload?: unknown } }): Promise<void>;
    /** Replaced by the tests that observe what startup queued. */
    lifecycle: {
      jobs: {
        push(options: MaintenanceJobPush): Promise<unknown>;
        list(): Array<{ id?: string }>;
      };
    };
    settleWhenDone(
      sessionId: string,
      operationId: string,
      reserved: number,
      options?: { recovering?: boolean }
    ): Promise<void>;
    sandboxFor(sessionId: string): SandboxFake;
    harnessContext?: unknown;
  };
}

/**
 * The drainer's own queue.
 *
 * `Lifecycle.jobs` on the root is scoped to the root capability, so a settlement job
 * pushed by the drainer is invisible there. This reads the queue the drainer owns —
 * the one the alarm actually dispatches from.
 */
function drainerJobs(seam: ReturnType<typeof seams>): string[] {
  const drainer = seam.settleDrainer as unknown as {
    lifecycle: { jobs: { list(): Array<{ id?: string }> } };
  };
  return drainer.lifecycle.jobs
    .list()
    .map((job) => job.id ?? '')
    .filter((id) => id.startsWith('settle:'));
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
    syncDown: async () => ({ files: 0, bytes: 0 }),
    removeBackup: async () => {},
    ...overrides,
  };
}

/**
 * Capture the settlement promise `submit` hands to `ctx.waitUntil`.
 *
 * `submit` returns as soon as the prompt is admitted; the charge rides the
 * promise it leaves behind. Awaiting that exact promise is how the test observes
 * the settlement deterministically — polling `settled:` would race it.
 */
function captureWaitUntil(instance: AgentSession): {
  settlement(): Promise<unknown>;
  restore(): void;
} {
  const ctx = (
    instance as unknown as {
      ctx: { waitUntil(p: Promise<unknown>): void };
    }
  ).ctx;
  const original = ctx.waitUntil;
  let handed: Promise<unknown> | undefined;
  ctx.waitUntil = (p) => {
    handed = p;
  };
  return {
    settlement() {
      if (!handed) throw new Error('submit did not hand off a settlement');
      return handed;
    },
    restore() {
      ctx.waitUntil = original;
    },
  };
}

/**
 * Drive exactly one `submit` and report what settlement did with it.
 *
 * The transcript is a closure: `history` is what the conversation already holds
 * when the seed runs, and `runTokens` is appended when `wait` resolves — the
 * point at which a real run's assistant entry is committed. `submit` is stubbed
 * to read `settled:` at admission, which is the only moment that proves the seed
 * ran before the run, without needing a model.
 */
async function submitOnce(
  instance: AgentSession,
  state: DurableObjectState,
  options: {
    sessionId: string;
    operationId: string;
    history: unknown[];
    runTokens: number;
    prepare?(seam: ReturnType<typeof seams>): Promise<void>;
  }
): Promise<{
  seededAtSubmit: number | undefined;
  settled: number | undefined;
  posts: SettleIntent[];
}> {
  const seam = seams(instance);
  let records = [...options.history];
  let seededAtSubmit: number | undefined;

  seam.harness.messages = async () => records;
  seam.harness.submit = async () => {
    seededAtSubmit = await state.storage.get<number>(
      `settled:${options.sessionId}`
    );
    return { accepted: true, operationId: options.operationId };
  };
  seam.harness.session = () => ({
    wait: async () => {
      records = [...records, assistantEntry('run answer', options.runTokens)];
      return { status: 'done' };
    },
    reset: async () => {},
  });
  seam.sandboxFor = () => quietSandbox();
  const { posts, port } = countingPort();
  seam.settlePort = port;
  await options.prepare?.(seam);

  const handed = captureWaitUntil(instance);
  try {
    await instance.submit({
      sessionId: options.sessionId,
      text: 'hello',
      operationId: options.operationId,
    });
    await handed.settlement();
  } finally {
    handed.restore();
  }

  return {
    seededAtSubmit,
    settled: await state.storage.get<number>(`settled:${options.sessionId}`),
    posts,
  };
}

describe('settled baseline at submit', () => {
  it('seeds the watermark from history the conversation already holds', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-seed'));

    const result = await runInDurableObject(stub, (instance, state) =>
      submitOnce(instance, state, {
        sessionId: 'conv-seed',
        operationId: 'op-seed',
        // A conversation created before `settled:` existed: 900 tokens of
        // history and no watermark. Without the seed its next run bills all 900.
        history: [assistantEntry('before the baseline', 900)],
        runTokens: 100,
      })
    );

    // 900 at admission proves the seed ran before the run and took the history;
    // then only this run's own 100 is charged.
    expect(result.seededAtSubmit).toBe(900);
    expect(result.posts.map((intent) => intent.tokens)).toEqual([100]);
    expect(result.settled).toBe(1000);
  });

  it('seeds 0 for a fresh conversation, and prices only its own run', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-seed-0'));

    const result = await runInDurableObject(stub, (instance, state) =>
      submitOnce(instance, state, {
        sessionId: 'conv-fresh',
        operationId: 'op-fresh',
        // The control: no history at all.
        history: [],
        runTokens: 100,
      })
    );

    // 0, not `undefined`: the seed writes the key even when there is nothing to
    // carry over, because its presence is what says "the baseline is known".
    expect(result.seededAtSubmit).toBe(0);
    expect(result.posts.map((intent) => intent.tokens)).toEqual([100]);
    expect(result.settled).toBe(100);
  });

  it('seeds from the subtree total, so a child’s spend is not billed again', async () => {
    const stub = env.SESSION.get(
      env.SESSION.idFromName('user-settle-seed-sub')
    );

    const result = await runInDurableObject(stub, (instance, state) =>
      submitOnce(instance, state, {
        sessionId: 'conv-sub',
        operationId: 'op-sub',
        // The parent delegated before the baseline existed: 900 tokens of its
        // own transcript, plus 500 in a child's `pi.usage` ledger.
        history: [assistantEntry('parent history', 900)],
        runTokens: 100,
        async prepare(seam) {
          await state.storage.put('subagents:conv-sub', Date.now());
          seam.harnessContext = {};
          seam.harness.pi = async () => ({
            commit: async <R>(fn: (tx: UsageTx) => Promise<R>) =>
              fn({
                scanConversations: async () => ({ items: [{ id: 7 }] }),
                doc: async () => ({
                  models: { 'fake/model': { totalTokens: 500 } },
                  tools: {},
                }),
              }),
          });
        },
      })
    );

    // The baseline is the subtree — 900 parent + 500 child. A parent-only seed
    // would be 900 and would bill the child's 500 a second time on this run.
    expect(result.seededAtSubmit).toBe(1400);
    expect(result.posts.map((intent) => intent.tokens)).toEqual([100]);
    expect(result.settled).toBe(1500);
  });
});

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
          removeBackup: async () => {
            backupsRemoved.push('removeBackup');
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
    expect(result.backupsRemoved).toEqual(['removeBackup']);
    expect(result.failure).toBe('syncUp exploded');
  });
});

describe('workspace sync marker', () => {
  it('records the copy with the settle plan, and clears it only after syncUp', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-sync-1'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      // Every multi-key put that recorded a settle plan, by its keys.
      const planPuts: string[][] = [];
      const realPut = state.storage.put.bind(state.storage);
      state.storage.put = ((...args: unknown[]) => {
        const [first] = args;
        if (first && typeof first === 'object' && !(first instanceof Map)) {
          const keys = Object.keys(first as Record<string, unknown>);
          if (keys.some((key) => key.startsWith('settle-pending:'))) {
            planPuts.push(keys);
          }
        }
        return (realPut as (...inner: unknown[]) => unknown)(...args);
      }) as unknown as typeof state.storage.put;

      let markerBeforeSync: unknown;
      let syncCalls = 0;
      const outcome = await submitOnce(instance, state, {
        sessionId: 'conv-sync',
        operationId: 'op-sync',
        history: [],
        runTokens: 10,
        async prepare(prepared) {
          prepared.sandboxFor = () =>
            quietSandbox({
              syncUp: async () => {
                syncCalls += 1;
                // What the run's files depend on: the marker is on disk at the
                // moment the copy starts, not only after it was attempted.
                markerBeforeSync = await state.storage.get(
                  'workspace-sync-pending:conv-sync'
                );
                return { files: 1, bytes: 1, skipped: [] };
              },
            });
        },
      });

      return {
        ...outcome,
        planPuts,
        markerBeforeSync,
        syncCalls,
        markerAfterSync: await state.storage.get(
          'workspace-sync-pending:conv-sync'
        ),
      };
    });

    // One atomic put carries the settle plan and the workspace marker: an
    // eviction between `run_end` and the intent write can no longer price a run
    // whose files were never copied, with nothing recording the copy is owed.
    expect(result.planPuts).toHaveLength(1);
    expect(result.planPuts[0]).toEqual(
      expect.arrayContaining([
        'settle-pending:op-sync',
        'workspace-sync-pending:conv-sync',
      ])
    );
    expect(result.syncCalls).toBe(1);
    expect(result.markerBeforeSync).toBeDefined();
    // Cleared because `syncUp` answered, and only then.
    expect(result.markerAfterSync).toBeUndefined();
  });

  it('keeps the marker when syncUp fails, and a later alarm drains it', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-settle-sync-2'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      let answer: () => Promise<{
        files: number;
        bytes: number;
        skipped: string[];
      }> = async () => {
        throw new Error('r2 down');
      };
      const outcome = await submitOnce(instance, state, {
        sessionId: 'conv-sync-fail',
        operationId: 'op-sync-fail',
        history: [],
        runTokens: 10,
        async prepare(prepared) {
          prepared.sandboxFor = () => quietSandbox({ syncUp: () => answer() });
        },
      });
      // The settle finished (the transcript reports success) but its copy did
      // not land: the marker has to say so.
      const afterSettle = await state.storage.get(
        'workspace-sync-pending:conv-sync-fail'
      );

      // The next activation queues one job for the marker, deterministically
      // named after the conversation.
      const pushes: Array<{ id?: string; fn?: string; payload?: unknown }> = [];
      seam.lifecycle = {
        jobs: {
          push: async (options: MaintenanceJobPush) => {
            pushes.push(options);
            return options;
          },
        },
      } as unknown as typeof seam.lifecycle;
      await instance.onStart();

      // That alarm's dispatch still cannot reach R2: the marker stays and the
      // failure is logged under its own event.
      const logged: string[] = [];
      const logSpy = vi
        .spyOn(console, 'log')
        .mockImplementation((...args: unknown[]) => {
          logged.push(args.map(String).join(' '));
        });
      await seam.onJob({
        job: { fn: 'workspace-sync', payload: { sessionId: 'conv-sync-fail' } },
      });
      const afterFailedDrain = await state.storage.get(
        'workspace-sync-pending:conv-sync-fail'
      );

      // A later alarm, with the bucket answering again.
      answer = async () => ({ files: 1, bytes: 1, skipped: [] });
      await seam.onJob({
        job: { fn: 'workspace-sync', payload: { sessionId: 'conv-sync-fail' } },
      });
      logSpy.mockRestore();

      return {
        posts: outcome.posts,
        afterSettle,
        pushes,
        afterFailedDrain,
        afterDrain: await state.storage.get(
          'workspace-sync-pending:conv-sync-fail'
        ),
        logged,
      };
    });

    // The run was priced (one settlement), so the failure is not a charge story:
    // it is a files story, and the marker is the whole of it.
    expect(result.posts).toHaveLength(1);
    expect(result.afterSettle).toBeDefined();
    expect(result.pushes.map((push) => push.id)).toContain(
      'workspace-sync:conv-sync-fail'
    );
    expect(result.afterFailedDrain).toBeDefined();
    expect(
      result.logged.some((line) =>
        line.includes('session.workspace_sync_failed')
      )
    ).toBe(true);
    // The retry path drained it once the copy succeeded.
    expect(result.afterDrain).toBeUndefined();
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

  it('leaves no retry job behind when the Worker accepts the settlement', async () => {
    const stub = env.SESSION.get(
      env.SESSION.idFromName('user-settle-drain-ok')
    );

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      seam.harness.session = () => ({
        wait: async () => ({ status: 'done' }),
        reset: async () => {},
      });
      seam.harness.messages = async () => [assistantEntry('answer', 100)];
      seam.sandboxFor = () => quietSandbox();
      seam.settlePort = { post: async () => ({ ok: true }) };

      await seam.settleWhenDone('conv-drain-ok', 'op-drain-ok', 0);

      return {
        intent: await state.storage.get('settle-intent:op-drain-ok'),
        retry: await state.storage.get('settle-retry:op-drain-ok'),
        // The queue is the assertion: a successful delivery must not leave a
        // settlement job for the alarm to wake for.
        settleJobs: drainerJobs(seam),
      };
    });

    // Delivered, so nothing is owed and nothing is scheduled. Queueing before the
    // flush made every success carry a due job that could only wake and no-op.
    expect(result.intent).toBeUndefined();
    expect(result.retry).toBeUndefined();
    expect(result.settleJobs).toEqual([]);
  });

  it('queues one retry only after a flush that failed', async () => {
    const stub = env.SESSION.get(
      env.SESSION.idFromName('user-settle-drain-fail')
    );

    const result = await runInDurableObject(stub, async (instance) => {
      const seam = seams(instance);
      seam.harness.session = () => ({
        wait: async () => ({ status: 'done' }),
        reset: async () => {},
      });
      seam.harness.messages = async () => [assistantEntry('answer', 100)];
      seam.sandboxFor = () => quietSandbox();
      let queuedAtFlush: string[] = [];
      let flushed = false;
      seam.settlePort = {
        post: async () => {
          flushed = true;
          // Flush first: when the POST runs, nothing may be queued for it yet.
          queuedAtFlush = drainerJobs(seam);
          return { ok: false, retryable: true, reason: 'http 503' };
        },
      };

      await seam.settleWhenDone('conv-drain-fail', 'op-drain-fail', 0);

      return { flushed, queuedAtFlush, queued: drainerJobs(seam) };
    });

    // The failed flush is retried exactly once, and only after it failed.
    expect(result.flushed).toBe(true);
    expect(result.queuedAtFlush).toEqual([]);
    expect(result.queued).toEqual(['settle:op-drain-fail']);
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
