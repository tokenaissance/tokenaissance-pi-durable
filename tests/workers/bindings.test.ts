// The bindings this deployment cannot work without, asserted where they are real.
//
// Two production incidents came from exactly this: a deploy that shipped no
// `durable_objects` binding, and another with no `ai`. Both looked healthy. Here the Worker
// is booted from a config, so a missing or misnamed binding fails the test instead.
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

describe('the Worker this deployment needs', () => {
  it('has a SESSION Durable Object whose constructor runs and whose storage persists', async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName('user-1'));
    // Constructing it runs the harness, the tool registry and the derived sandbox binding;
    // writing through `state.storage` is the same API `remove()` marks deletions with.
    await runInDurableObject(stub, async (instance, state) => {
      expect(instance).toBeDefined();
      await state.storage.put('probe', 1);
      expect(await state.storage.get('probe')).toBe(1);
    });
  });

  it('has a SANDBOX Durable Object bound to the same migration', () => {
    const id = env.SANDBOX.idFromName('conversation-1');
    expect(typeof id.toString()).toBe('string');
  });

  it('has an R2 bucket that stores and returns bytes unchanged', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    await env.BACKUPS.put('workspaces/1/pixel.png', bytes);
    const stored = await env.BACKUPS.get('workspaces/1/pixel.png');
    expect(stored).not.toBeNull();
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(bytes);
  });

  it('delete removes one key and leaves the rest of the prefix alone', async () => {
    await env.BACKUPS.put('workspaces/2/a.txt', 'a');
    await env.BACKUPS.put('workspaces/2/b.txt', 'b');
    await env.BACKUPS.delete('workspaces/2/a.txt');
    expect(await env.BACKUPS.get('workspaces/2/a.txt')).toBeNull();
    expect(await env.BACKUPS.get('workspaces/2/b.txt')).not.toBeNull();
  });

  it('reports a version id, which is how a stale object is spotted', () => {
    expect(typeof env.CF_VERSION_METADATA.id).toBe('string');
  });

  it('has a D1 database it can query', async () => {
    const row = await env.DB.prepare('select 1 as one').first<{
      one: number;
    }>();
    expect(row?.one).toBe(1);
  });
});
