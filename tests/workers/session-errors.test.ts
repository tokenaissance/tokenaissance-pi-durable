// The ownership probe against a real Durable Object and a real RPC boundary.
//
// `conversationBelongsTo` is what every route uses to decide whether an id is the
// caller's. The unit test (`tests/agent-errors.test.ts`) proves the routes answer
// 404 for a *plain* error named `SubagentConversationError`; this test proves the
// real object produces that situation: `messages()` refuses an adopted child, the
// error crosses RPC, and the probe reads it as "not one of yours" rather than
// throwing. With the old `instanceof` check this is the case that would have
// leaked as a 500 (or, for a foreign id, as a distinguishable error).
import { conversationBelongsTo } from '@/server/agent/session-gateway';
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

/** The private seam that records a child; production reaches it via the tool. */
interface SubagentSeams {
  adoptSubagent(childId: string, parentId: string): Promise<void>;
}

describe('a subagent conversation is not one of the user’s conversations', () => {
  it('answers false for the child and true for its parent, through the stub', async () => {
    const userId = 'user-session-errors-1';
    const childId = 'child-1';
    const stub = env.SESSION.get(env.SESSION.idFromName(userId));

    const parentId = await runInDurableObject(stub, async (instance) => {
      const parent = await instance.create();
      await (instance as unknown as SubagentSeams).adoptSubagent(
        childId,
        parent.id
      );
      return parent.id;
    });

    // The Worker's own channel to its bindings; `src/server.ts` sets this per
    // request, and the test process has no request to borrow one from.
    (globalThis as { __CF_ENV__?: unknown }).__CF_ENV__ = {
      SESSION: env.SESSION,
    };

    await expect(conversationBelongsTo(userId, childId)).resolves.toBe(false);
    // The refusal is about the child, not about the user: the parent still
    // answers "yes", so the probe did not simply stop finding conversations.
    await expect(conversationBelongsTo(userId, parentId)).resolves.toBe(true);
  });
});
