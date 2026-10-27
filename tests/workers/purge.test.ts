// Account erasure against a real Durable Object.
//
// `remove` archives a conversation; `purge` is the only thing that erases. What
// this proves is the storage half: after it runs the object is empty, so the next
// reader cannot find a transcript even if it looks for one.
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

describe('purging an account', () => {
  it('leaves the object with no storage at all', async () => {
    const userId = 'user-purge-1';
    const stub = env.SESSION.get(env.SESSION.idFromName(userId));

    const result = await runInDurableObject(stub, async (instance, state) => {
      // What a used account leaves behind: the archive marker and a settled run.
      await state.storage.put('deleted:7', Date.now());
      await state.storage.put('settled-op:abc', Date.now());
      const before = (await state.storage.list()).size;

      const purged = await instance.purge();
      const after = await state.storage.list();
      return { before, purged, after: after.size };
    });

    expect(result.before).toBeGreaterThan(0);
    expect(result.after).toBe(0);
    // pi bootstraps one conversation when the object is first opened, so an account
    // that never prompted still owns one; the count is what purge acted on, not a
    // guess from the keys.
    expect(result.purged).toEqual({ conversations: 1 });
  });

  it('is idempotent: a second purge finds nothing and still succeeds', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-purge-2'));
    const twice = await runInDurableObject(stub, async (instance) => {
      await instance.purge();
      return instance.purge();
    });
    // The second call is refused by nothing and fails on nothing: the object is
    // already empty, and erasing emptiness is a success.
    expect(typeof twice).toBe('object');
  });
});
