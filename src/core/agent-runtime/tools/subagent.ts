/**
 * `subagent` — hand one bounded task to a child conversation.
 *
 * Layer: Interface Adapters. It lives beside the other pi tools under
 * `core/agent-runtime/tools` because that is where the registry installs them,
 * but its job is a boundary: pi's `ToolRegistration` on one side, this object's
 * conversation, workspace and visibility policy on the other.
 *
 * pi-durable already has the mechanism: a conversation can be created with an
 * explicit `ownership: { kind: 'task', taskId }`, which makes it a child of the
 * task that created it, and the harness keeps running both. This tool is the
 * adapter that decides *when* that happens: one child per tool task, one level
 * deep, in the parent's workspace, and the child's answer is the tool result.
 *
 * What the tool does not do:
 * - it never sets `result.usage`. A child run has its own ledger (`pi.usage`
 *   on the child conversation); charging it to the parent's tool result would
 *   bill the same tokens twice, once here and once in the subtree settlement
 *   (`AgentSession.settleWhenDone` pages the children and adds them).
 * - it does not own its workspace: a child resolves to the parent's container
 *   through the object's marker, so a child that ran with its own id would get
 *   an empty container and a cold start.
 *
 * Replay is safe by construction: the task's own child is found by
 * `scanConversations({ ownerTaskId })` and the submission dedupes on
 * `requestId: subagent:<taskId>`, so a re-executed call continues the same
 * child instead of creating a second one.
 */
import {
  configure,
  defineTool,
  type ConversationHandle,
  type EntryRecord,
  type SettledSubmissionRecord,
  type ToolRegistration,
} from '@earendil-works/pi-durable';

import {
  maySpawnChild,
  SUBAGENT_ANSWER_MAX_CHARS,
  SUBAGENT_MAX_CONCURRENT,
  SUBAGENT_MAX_DEPTH,
  SUBAGENT_TIMEOUT_MS,
  truncateAnswer,
} from '@/modules/agent/domain/subagent';

/** The name the model sees, and the name `configure` removes from a child. */
export const SUBAGENT_TOOL = 'subagent';

/**
 * What the tool needs from the Durable Object that hosts it.
 *
 * Both answers are the object's business, not the tool's: which conversations
 * are children, and that a child stays out of the user's list. The tool never
 * reads `ctx.storage`, so the storage keys remain in one place.
 */
export interface SubagentHost {
  /** True when this conversation was created by the tool (depth 1 reached). */
  isSubagent(conversationId: string): Promise<boolean>;
  /** Record `childId` as a child of `parentId`. Idempotent, durable. */
  adoptChild(childId: string, parentId: string): Promise<void>;
}

/** pi's invocation context, without importing chord (pi does not re-export it). */
type ToolContext = Parameters<ToolRegistration['execute']>[2];

/** Host-independent knobs. The production path leaves them at their defaults. */
export interface SubagentToolOptions {
  /** Wall-clock budget of one child run, from admission to answer. */
  timeoutMs?: number;
}

/**
 * A child run that outlived its budget.
 *
 * Named so the tool can tell it apart from the parent's own cancellation: a
 * timeout stops the child and answers the model, while a cancelled parent
 * aborts the tool call.
 *
 * The message names the budget that actually elapsed, in milliseconds: the
 * budget is a seam, and a message that printed the module constant would lie
 * about a configuration with a different one.
 */
export class SubagentTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(
      `The child agent did not answer within ${timeoutMs} ms and was stopped.`
    );
    this.name = 'SubagentTimeoutError';
  }
}

/**
 * A FIFO gate with a fixed number of slots.
 *
 * `executionMode: 'sequential'` serializes one round, but two conversations in
 * one object can call the tool at the same time; this is what keeps the
 * container from running more than `max` child sessions at once. Waiting is
 * correct rather than refusing: the child is cheap to queue, and a refusal
 * would make the model retry blind.
 */
class LeaseGate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly max: number) {}

  acquire(): Promise<() => void> {
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve(this.releaser());
    }
    return new Promise<() => void>((resolve) => {
      this.waiting.push(() => {
        this.active += 1;
        resolve(this.releaser());
      });
    });
  }

  /** Idempotent: a double release would hand out a slot that is still in use. */
  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.waiting.shift()?.();
    };
  }
}

export function createSubagentTool(
  host: SubagentHost,
  { timeoutMs = SUBAGENT_TIMEOUT_MS }: SubagentToolOptions = {}
): ToolRegistration {
  const leases = new LeaseGate(SUBAGENT_MAX_CONCURRENT);

  // The registration removes itself from a child's agent, so `execute` needs
  // the value it is being defined into. The body runs after initialization.
  const tool: ToolRegistration = defineTool({
    name: SUBAGENT_TOOL,
    // Re-running after an interruption is deliberate: the child is found by
    // owner task id and the input dedupes on request id, so the second run
    // continues the first rather than starting a second child.
    replay: 'safe',
    // One call makes the whole round sequential: children run one at a time,
    // and a round of delegated work costs one container's worth of context.
    executionMode: 'sequential',
    description: `Delegate one self-contained task to a child agent that works in the same workspace and returns its final answer (at most ${SUBAGENT_ANSWER_MAX_CHARS} characters). The child starts with its own empty conversation — give it everything it needs in the task, because it cannot see this conversation. Use it for a bounded side task (research one question, produce one file); do not use it to split work that needs your own context. A child cannot create another child.`,
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description:
            'The complete instruction for the child, including paths, expected output and any constraints. The child cannot see this conversation.',
        },
      },
      required: ['task'],
    },
    async execute(args: { task: string }, api, context) {
      const task = String(args.task ?? '').trim();
      if (!task) {
        return errorResult(
          '`task` is required: the child cannot see this conversation, so the instruction must stand alone.'
        );
      }

      const parentId = String(api.conversationId);
      // Depth 1 is structural (the tool is removed from a child's agent) *and*
      // enforced here: a model can still name a tool it was not offered, and a
      // rollout can run a child configured by the previous build.
      if (!maySpawnChild(await host.isSubagent(parentId))) {
        return errorResult(
          `A subagent cannot create another subagent (depth limit ${SUBAGENT_MAX_DEPTH}). Do the task yourself.`
        );
      }

      // Replay: this tool task may already own a child from a previous attempt.
      const existing = await api.commit(
        (tx) => tx.scanConversations({ ownerTaskId: api.taskId }, 1),
        context
      );
      const childId =
        existing.items[0]?.id ??
        (
          await api.commit(
            (tx) =>
              tx.createConversation({
                ownership: { kind: 'task', taskId: api.taskId },
              }),
            context
          )
        ).id;

      // Before the child runs anything: the marker is what makes its env
      // resolve to this workspace (an unmarked child gets an empty container)
      // and what keeps it out of the user's session list.
      await host.adoptChild(String(childId), parentId);
      // Structural depth 1: the child's agent is this one minus this tool. Note
      // that `configure` replaces the whole `tools` field, so a parent
      // allow-list would not be inherited as an allow-list; this deployment
      // never sets one, and a future per-conversation filter would have to
      // merge with the parent's state here instead of overwriting it.
      await api.commit(
        (tx) => configure(tx, childId, { tools: { remove: [tool] } }),
        context
      );

      const release = await leases.acquire();
      try {
        const child = await api.conversation(childId, context);
        if (!child) {
          return errorResult(
            'The child conversation could not be opened; nothing was delegated.'
          );
        }
        const submission = await child.submit(
          {
            type: 'input',
            content: task,
            // Scoped to the child conversation and stable across replays of
            // this task, so the input is admitted exactly once.
            requestId: `subagent:${api.taskId}`,
          },
          context
        );

        let settled: SettledSubmissionRecord;
        try {
          settled = await withTimeout(submission.wait(context), timeoutMs);
        } catch (error) {
          if (error instanceof SubagentTimeoutError) {
            await stopChild(child, context);
            return errorResult(error.message);
          }
          // The parent's run was cancelled or the child handle failed: make
          // sure the child is not left running unattended, then rethrow so the
          // tool task ends the way the parent's run did.
          await stopChild(child, context);
          throw error;
        }

        // `status` alone is not enough for the type: a passive `write` settles
        // `done` too, and it carries no answer. This submission is an `input`,
        // so both checks are true on the only path that has an answer.
        if (settled.status !== 'done' || settled.type !== 'input') {
          return errorResult(
            `The child agent could not answer: ${
              settled.status === 'done'
                ? 'the submission was not an input'
                : (settled.reason ?? 'no reason reported')
            }`
          );
        }

        const entry = await api.commit(
          (tx) => tx.entry(settled.answer),
          context
        );
        const answer = truncateAnswer(answerTextOf(entry));
        return {
          content: [
            {
              type: 'text' as const,
              text: answer.text || '(the child agent returned no text)',
            },
          ],
          details: { childId: String(childId), truncated: answer.truncated },
        };
      } finally {
        release();
      }
    },
  });

  return tool;
}

/**
 * Wait for the child, or stop it at the wall-clock budget.
 *
 * Racing the wait keeps the timeout out of pi's context machinery: the parent's
 * `context` still cancels the wait when the run is stopped, and a timeout
 * rejects with a type the caller recognises.
 */
async function withTimeout(
  wait: Promise<SettledSubmissionRecord>,
  timeoutMs: number
): Promise<SettledSubmissionRecord> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      wait,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new SubagentTimeoutError(timeoutMs)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Stop the child after a failed wait.
 *
 * Best effort on purpose: the parent's cancellation is the reason this runs in
 * one of the two paths, so the abort itself may be refused. A child that is
 * still admitted is durable work owned by this tool task, which pi aborts with
 * the task.
 */
async function stopChild(
  child: ConversationHandle,
  context: ToolContext
): Promise<void> {
  await child.abort(context).catch(() => undefined);
}

/** The final assistant text of one committed entry. */
function answerTextOf(entry: EntryRecord | undefined): string {
  if (!entry?.model) return '';
  const parts: string[] = [];
  for (const message of entry.model) {
    if (message.role !== 'assistant') continue;
    for (const content of message.content) {
      if (content.type === 'text') parts.push(content.text);
    }
  }
  return parts.join('\n').trim();
}

/** An expected refusal: the model reads it, the round still completes. */
function errorResult(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
    isError: true,
  };
}
