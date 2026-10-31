// The `subagent` tool against a real Durable Object.
//
// What is real here: the object's storage (the `subagent:` marker that hides a
// child from `list()` and routes it to the parent's workspace), the list filter
// that reads it, the depth refusal, and the tool's own execute path — creation,
// marking, configure, submit, answer projection and truncation.
//
// What is stubbed: pi's transaction (`createConversation`, `scanConversations`,
// `entry`, `doc`) and the child's submit/wait. That is the same seam the
// settlement worker tests use for `harness.messages`/`session`: a worker has no
// model, and stopping short of generation is what keeps this a test of the
// adapter rather than of pi. `list()`'s own harness calls are stubbed too, so
// the child id is one the object is told about.
//
// Unproven here, and the reason a live deployment is still required:
// - the real `tx.createConversation({ ownership: { kind: 'task' } })` edge and
//   the `scanConversations({ ownerTaskId })` replay lookup against pi's tables;
// - a child actually generating, running tools in the parent's container, and
//   its `pi.usage` being counted by the parent's settlement;
// - the two-conversation concurrency the lease gate exists for (one run is all
//   this test drives).
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type { AgentSession } from '@/core/agent-runtime/agent-session';
import { createSubagentTool } from '@/core/agent-runtime/tools/subagent';
import { SUBAGENT_SCAN_MAX_PAGES } from '@/modules/agent/domain/subagent';
import type { SettleIntent, SettlePort } from '@/modules/agent/ports';

interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
  details?: { childId?: string; truncated?: boolean };
}

interface ToolUnderTest {
  execute(
    args: { task: string },
    api: unknown,
    context: unknown
  ): Promise<ToolResult>;
}

/** The parts of `AgentSession` these tests drive directly. */
function seams(instance: AgentSession) {
  return instance as unknown as {
    harness: {
      sessions: { list(): Promise<{ id: string; busy: boolean }[]> };
      messages(options?: { session?: string }): Promise<unknown[]>;
    };
    isSubagentConversation(id: string): Promise<boolean>;
    adoptSubagent(childId: string, parentId: string): Promise<void>;
  };
}

function toolFor(seam: ReturnType<typeof seams>): ToolUnderTest {
  return createSubagentTool({
    isSubagent: (id) => seam.isSubagentConversation(id),
    adoptChild: (childId, parentId) => seam.adoptSubagent(childId, parentId),
  }) as unknown as ToolUnderTest;
}

interface FakeRun {
  api: unknown;
  created: number[];
  submissions: Array<Record<string, unknown>>;
  docs: Map<number, Record<string, unknown>>;
}

/**
 * pi's transaction and child handle, in memory.
 *
 * `replayChild` is what the task's `scanConversations({ ownerTaskId })` finds:
 * absent on a first run, an id when the tool is re-executed after a crash.
 */
function fakeRun(options: {
  conversationId: number;
  taskId: number;
  replayChild?: number;
  answer?: string;
}): FakeRun {
  const created: number[] = [];
  const submissions: Array<Record<string, unknown>> = [];
  const docs = new Map<number, Record<string, unknown>>();
  let nextId = 100;

  const tx = {
    scanConversations: async () => ({
      items:
        options.replayChild === undefined
          ? []
          : [{ id: options.replayChild, owner: { conversationId: 1 } }],
      next: undefined,
    }),
    createConversation: async () => {
      nextId += 1;
      created.push(nextId);
      return { id: nextId };
    },
    // `configure()` writes into this; keeping the object makes the child's
    // agent state observable without a second fake.
    doc: async (_token: unknown, id: number) => {
      let value = docs.get(id);
      if (!value) {
        value = {};
        docs.set(id, value);
      }
      return value;
    },
    entry: async () => ({
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: options.answer ?? 'child answer' }],
        },
      ],
    }),
  };

  const api = {
    conversationId: options.conversationId,
    taskId: options.taskId,
    commit: async (change: (tx: unknown) => unknown) => change(tx),
    conversation: async (id: number) => ({
      id,
      submit: async (submission: Record<string, unknown>) => {
        submissions.push(submission);
        return {
          wait: async () => ({
            type: 'input',
            status: 'done',
            answer: 7,
            conversationId: id,
            id: 1,
          }),
        };
      },
      abort: async () => undefined,
      waitForIdle: async () => undefined,
    }),
  };

  return { api, created, submissions, docs };
}

describe('subagent visibility', () => {
  it('creates a child that the list never shows', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-subagent-list'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      // The object's harness reports both conversations, as `PiSessions.list()`
      // does: the user's and the child the tool created.
      seam.harness.sessions = {
        list: async () => [
          { id: '1', busy: false },
          { id: '101', busy: false },
        ],
      };
      seam.harness.messages = async () => [];

      const run = fakeRun({
        conversationId: 1,
        taskId: 9001,
        answer: 'the file says 42',
      });
      const tool = toolFor(seam);
      const out = await tool.execute({ task: 'read notes.txt' }, run.api, {});

      return {
        listed: (await instance.list()).map(
          (summary: { id: string }) => summary.id
        ),
        childId: String(run.created[0]),
        marker: await state.storage.get<string>('subagent:101'),
        requestId: run.submissions[0]?.requestId,
        content: run.submissions[0]?.content,
        // Depth 1 is structural as well: the child's agent lost this tool.
        childTools: run.docs.get(101)?.tools,
        answer: out.content?.[0]?.text,
        isError: out.isError === true,
      };
    });

    // The child exists and is marked as the child of the parent.
    expect(result.childId).toBe('101');
    expect(result.marker).toBe('1');
    // The marker is what the list filter reads: the user sees only their own.
    expect(result.listed).toEqual(['1']);
    // The submission is scoped to this tool task, so a replay dedupes on it.
    expect(result.requestId).toBe('subagent:9001');
    expect(result.content).toBe('read notes.txt');
    // The child cannot offer the tool back to the model.
    expect(result.childTools).toEqual({ remove: ['subagent'] });
    expect(result.answer).toBe('the file says 42');
    expect(result.isError).toBe(false);
  });

  it('reuses the child the same tool task already created', async () => {
    const stub = env.SESSION.get(
      env.SESSION.idFromName('user-subagent-replay')
    );

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      seam.harness.sessions = { list: async () => [] };
      seam.harness.messages = async () => [];

      const run = fakeRun({
        conversationId: 1,
        taskId: 9002,
        replayChild: 55,
        answer: 'resumed',
      });
      const tool = toolFor(seam);
      const out = await tool.execute({ task: 'same task' }, run.api, {});

      return {
        created: run.created.length,
        marker: await state.storage.get<string>('subagent:55'),
        children: (await instance.list()).length,
        answer: out.content?.[0]?.text,
      };
    });

    expect(result.created).toBe(0);
    expect(result.marker).toBe('1');
    expect(result.children).toBe(0);
    expect(result.answer).toBe('resumed');
  });
});

describe('subagent bounds', () => {
  it('refuses to let a child create a child', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-subagent-depth'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = seams(instance);
      seam.harness.sessions = { list: async () => [] };
      seam.harness.messages = async () => [];
      // Conversation 9 is itself a child: it may not delegate again.
      await state.storage.put('subagent:9', '1');

      const run = fakeRun({ conversationId: 9, taskId: 9003 });
      const tool = toolFor(seam);
      const out = await tool.execute({ task: 'nested task' }, run.api, {});

      return {
        created: run.created.length,
        isError: out.isError === true,
        text: out.content?.[0]?.text ?? '',
      };
    });

    // Nothing was written: no conversation, no submission, no marker.
    expect(result.created).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('cannot create another subagent');
  });

  it('cuts a long answer at the cap and says it was cut', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-subagent-cap'));

    const result = await runInDurableObject(stub, async (instance) => {
      const seam = seams(instance);
      seam.harness.sessions = { list: async () => [] };
      seam.harness.messages = async () => [];

      const run = fakeRun({
        conversationId: 1,
        taskId: 9004,
        answer: 'y'.repeat(20_000),
      });
      const out = await toolFor(seam).execute(
        { task: 'write a long report' },
        run.api,
        {}
      );
      return {
        text: out.content?.[0]?.text ?? '',
        truncated: out.details?.truncated,
        childId: out.details?.childId,
      };
    });

    // The parent keeps the head of the answer and a notice, not 20k characters.
    expect(result.text.startsWith('y'.repeat(8_000))).toBe(true);
    expect(result.text).toContain('[answer truncated at 8000 characters]');
    expect(result.text.length).toBeLessThan(8_100);
    expect(result.truncated).toBe(true);
    expect(result.childId).toBe('101');
  });
});

describe('subagent settlement', () => {
  /** One assistant turn with token usage, in the shape pi commits. */
  function assistantEntry(turnTokens: number) {
    return {
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'parent answer' }],
          usage: { input: turnTokens, output: 0, totalTokens: turnTokens },
          timestamp: 1_700_000_000_000,
        },
      ],
    };
  }

  interface SettlementSeam {
    harness: {
      messages(options?: { session?: string }): Promise<unknown[]>;
      session(id?: string): {
        wait(operationId: string): Promise<{ status: string }>;
        reset(handoff?: string): Promise<void>;
      };
      pi(): Promise<{
        commit<T>(
          change: (tx: unknown) => T | Promise<T>,
          context: unknown
        ): Promise<T>;
      }>;
    };
    /**
     * pi's background context. The factory sets it when it opens the harness;
     * these tests stub `pi()` itself, so the seam carries it instead.
     */
    harnessContext?: unknown;
    settlePort: SettlePort;
    sandboxFor(id: string): {
      workspaceBytes(id: string): Promise<number>;
      syncUp(
        id: string
      ): Promise<{ files: number; bytes: number; skipped: string[] }>;
      removeBackup(id: string): Promise<void>;
    };
    settleWhenDone(
      sessionId: string,
      operationId: string,
      reserved: number
    ): Promise<void>;
  }

  function settlementSeams(instance: AgentSession): SettlementSeam {
    return instance as unknown as SettlementSeam;
  }

  function quietSandbox(): ReturnType<SettlementSeam['sandboxFor']> {
    return {
      workspaceBytes: async () => 0,
      syncUp: async () => ({ files: 1, bytes: 1, skipped: [] }),
      removeBackup: async () => {},
    };
  }

  it("bills a child's usage on the parent's settlement", async () => {
    const stub = env.SESSION.get(
      env.SESSION.idFromName('user-subagent-settle')
    );

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = settlementSeams(instance);
      seam.harness.messages = async () => [assistantEntry(100)];
      seam.harness.session = () => ({
        wait: async () => ({ status: 'done' }),
        reset: async () => {},
      });
      seam.sandboxFor = () => quietSandbox();
      // pi's two children, one page each: 900 tokens in a model bucket, 40 in a
      // tool bucket. Both are the child conversations' own ledgers.
      seam.harness.pi = async () => ({
        commit: async (change) =>
          change({
            scanConversations: async (
              _query: unknown,
              _limit: number,
              cursor: unknown
            ) =>
              cursor === undefined
                ? { items: [{ id: 2 }], next: { after: 2 } }
                : { items: [{ id: 3 }], next: undefined },
            doc: async (_token: unknown, id: number) =>
              id === 2
                ? { models: { 'model/a': { totalTokens: 900 } }, tools: {} }
                : { models: {}, tools: { bash: { totalTokens: 40 } } },
          }),
      });
      seam.harnessContext = {
        abortSignal: undefined,
        value: () => undefined,
        toString: () => '[context test]',
      };
      // The index the tool writes when it adopts a child.
      await state.storage.put('subagents:1', Date.now());

      const posts: SettleIntent[] = [];
      seam.settlePort = {
        post: async (intent: SettleIntent) => {
          posts.push(intent);
          return { ok: true } as const;
        },
      };
      await seam.settleWhenDone('1', 'op-subtree', 0);

      return {
        tokens: posts[0]?.tokens,
        watermark: posts[0]?.watermark,
        settled: await state.storage.get<number>('settled:1'),
      };
    });

    // 100 of the parent's own plus 900 + 40 from its two children.
    expect(result.tokens).toBe(1_040);
    expect(result.watermark).toBe(1_040);
    expect(result.settled).toBe(1_040);
  });

  it('stops paging a cursor that never ends', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-subagent-pages'));

    const result = await runInDurableObject(stub, async (instance, state) => {
      const seam = settlementSeams(instance);
      seam.harness.messages = async () => [assistantEntry(10)];
      seam.harness.session = () => ({
        wait: async () => ({ status: 'done' }),
        reset: async () => {},
      });
      seam.sandboxFor = () => quietSandbox();
      let pages = 0;
      seam.harness.pi = async () => ({
        commit: async (change) =>
          change({
            // A backend that always claims there is another page.
            scanConversations: async () => {
              pages += 1;
              return { items: [], next: { after: pages } };
            },
            doc: async () => ({ models: {}, tools: {} }),
          }),
      });
      seam.harnessContext = {
        abortSignal: undefined,
        value: () => undefined,
        toString: () => '[context test]',
      };
      await state.storage.put('subagents:1', Date.now());
      seam.settlePort = {
        post: async () => ({ ok: true }) as const,
      };

      await seam.settleWhenDone('1', 'op-pages', 0);
      return pages;
    });

    // The cap is what makes the loop terminate, and the pages it did read are
    // still part of the bill.
    expect(result).toBe(SUBAGENT_SCAN_MAX_PAGES);
  });
});

describe('subagent concurrency', () => {
  it('holds at most two children at once', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-subagent-lease'));

    const result = await runInDurableObject(stub, async (instance) => {
      const seam = seams(instance);
      seam.harness.sessions = { list: async () => [] };
      seam.harness.messages = async () => [];

      let active = 0;
      let peak = 0;
      const releases: Array<() => void> = [];
      let nextId = 100;

      // One conversation per call, each blocked inside `wait` so the run is
      // observably in flight. Without the lease all three would be here at once.
      const apiFor = (taskId: number) => {
        const tx = {
          scanConversations: async () => ({ items: [], next: undefined }),
          createConversation: async () => {
            nextId += 1;
            return { id: nextId };
          },
          doc: async () => ({}),
          entry: async () => ({ kind: 'pi.assistant', model: [] }),
        };
        return {
          conversationId: 1,
          taskId,
          commit: async (change: (t: unknown) => unknown) => change(tx),
          conversation: async (id: number) => ({
            id,
            submit: async () => {
              active += 1;
              peak = Math.max(peak, active);
              return {
                wait: () =>
                  new Promise((resolve) => {
                    releases.push(() => {
                      active -= 1;
                      resolve({ type: 'input', status: 'done', answer: 7 });
                    });
                  }),
              };
            },
            abort: async () => undefined,
          }),
        };
      };

      const tool = toolFor(seam);
      const runs = [1, 2, 3].map((taskId) =>
        tool.execute({ task: `task ${taskId}` }, apiFor(taskId), {})
      );

      // Let the first two reach `wait` and the third queue on the gate.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const peakBeforeRelease = peak;

      // Drain: each release hands its slot to the waiter behind it.
      for (let tick = 0; tick < 5; tick += 1) {
        while (releases.length > 0) releases.shift()?.();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await Promise.all(runs);

      return { peak: peakBeforeRelease, settled: peak };
    });

    // The third call waited: at most two children were running together.
    expect(result.peak).toBe(2);
    // And it did run once a slot freed, rather than being refused.
    expect(result.settled).toBe(2);
  });
});
