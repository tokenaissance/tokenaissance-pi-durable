// Removal against a real Durable Object and a real R2 bucket.
//
// The unit test proves the order of the injected steps; this proves the wiring: the marker
// lands in Durable Object storage, the R2 prefix is deleted through the Sandbox object, and
// a `dispose()` that cannot reach a container does not fail the removal.
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

describe('removing a conversation', () => {
  it('marks it deleted and deletes its R2 prefix, even when dispose fails', async () => {
    const userId = 'user-removal-1';
    const sessionId = 'conversation-1';
    const prefix = `workspaces/${sessionId}/`;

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

  it('leaves another conversation untouched', async () => {
    await env.BACKUPS.put(
      'workspaces/conversation-2/manifest.json',
      '{"version":1}'
    );
    const stub = env.SESSION.get(env.SESSION.idFromName('user-removal-2'));
    await runInDurableObject(stub, async (instance) => {
      await instance.remove('conversation-3');
    });
    expect(
      await env.BACKUPS.get('workspaces/conversation-2/manifest.json')
    ).not.toBeNull();
  });
});
