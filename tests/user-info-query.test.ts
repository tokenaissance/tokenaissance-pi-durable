// One `['user', 'info']` key, one queryFn. The invite gate and the profile form
// are two views of the same payload; when the form registered its own reader,
// whichever mounted last owned the cache and a save replaced the full shape with
// {name,email,image} — silently dropping `needsInvite` for the session.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';

import {
  selectNeedsInvite,
  selectUserProfile,
  userInfoKeys,
  userInfoQueryOptions,
  type UserInfo,
} from '@/modules/account/user-info';
import {
  needsInviteQueryOptions,
  userProfileQueryOptions,
} from '@/hooks/use-user-info';

const FULL: UserInfo = {
  id: 'user-1',
  name: 'Ada',
  email: 'ada@example.test',
  image: null,
  plan: 'trial',
  trialEndsAt: null,
  authorized: true,
  needsInvite: true,
};

/** Resolves once `condition` holds or the timeout expires. */
async function until(condition: () => boolean, timeoutMs = 2_000) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('timed out waiting for the query');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Replaces global fetch for one test and records the URLs it saw. */
function stubFetch(data: unknown) {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ code: 0, message: 'ok', data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test('the gate and the profile form share one key, one fetch and one reader', () => {
  const profile = userProfileQueryOptions();
  const full = userInfoQueryOptions();

  // Hierarchical and array-based, like `agentKeys`.
  assert.deepEqual(userInfoKeys.info(), ['user', 'info']);
  assert.deepEqual(userInfoKeys.info().slice(0, 1), userInfoKeys.all);
  assert.deepEqual(profile.queryKey, full.queryKey);

  // One queryFn: the profile view is a `select`, not a second registration.
  assert.equal(profile.queryFn, full.queryFn);
  assert.deepEqual(profile.select, selectUserProfile);

  // The two views, from the same payload.
  assert.deepEqual(selectUserProfile(FULL), {
    name: 'Ada',
    email: 'ada@example.test',
    image: '',
  });
  assert.equal(selectNeedsInvite(FULL), true);
});

test('a profile save keeps the full payload (needsInvite survives)', async () => {
  const { calls, restore } = stubFetch(FULL);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });

  // The layout mounts first: the invite gate reads the full payload.
  const gate = new QueryObserver(client, needsInviteQueryOptions(true));
  const stopGate = gate.subscribe(() => {});
  // The profile page mounts second, inside the layout.
  const profile = new QueryObserver(client, userProfileQueryOptions());
  const stopProfile = profile.subscribe(() => {});

  try {
    // `calls` is recorded when fetch is invoked; wait for the payload to land
    // in the cache and be selected by the observer.
    await until(() => gate.getCurrentResult().data !== undefined);
    assert.equal(calls.length, 1, 'two consumers must not fetch twice');
    assert.equal(gate.getCurrentResult().data, true);
    assert.deepEqual(profile.getCurrentResult().data, {
      name: 'Ada',
      email: 'ada@example.test',
      image: '',
    });

    // Saving the profile invalidates the canonical key, exactly like the form's
    // mutation onSuccess. The refetch must produce the full payload again.
    await client.invalidateQueries({ queryKey: userInfoKeys.info() });
    assert.equal(calls.length, 2);
    assert.equal(
      client.getQueryData<UserInfo>(userInfoKeys.info())?.needsInvite,
      true
    );
    assert.equal(gate.getCurrentResult().data, true);
    assert.deepEqual(profile.getCurrentResult().data, {
      name: 'Ada',
      email: 'ada@example.test',
      image: '',
    });
  } finally {
    stopProfile();
    stopGate();
    restore();
  }
});
