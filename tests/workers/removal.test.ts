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
});
