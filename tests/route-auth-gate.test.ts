// The signed-in areas are gated in the router, not after hydration.
//
// Before this, /settings, /admin and /agent answered a signed-out request with
// 200 plus the shell and redirected from an effect inside the app layout; only
// the API routes really enforced anything. The guard the root route mounts
// (`beforeLoad: requireSession`) now runs before the match renders, so the
// answer to a signed-out request is a redirect — and a public path never pays
// for the session read at all.
//
// The tests drive that same function with an injected session read: no request
// is served here, so what is checked is the decision (redirect vs pass vs not
// asked), not the transport around it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isRedirect } from '@tanstack/react-router';

import {
  isGuardedPath,
  requireSession,
  signInHref,
  type SessionUser,
} from '@/lib/route-guard';

const USER: SessionUser = {
  id: 'user-gate',
  email: 'gate@example.test',
  name: 'Gate',
};

/** One path, both halves of the location the router passes. */
function at(href: string) {
  const cut = href.search(/[?#]/);
  return {
    location: { pathname: cut === -1 ? href : href.slice(0, cut), href },
  };
}

/** The redirect the guard threw, or a failure explaining that it did not. */
async function redirectOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    assert.ok(
      isRedirect(error),
      `expected a router redirect, got ${String(error)}`
    );
    return (error as { options?: { href?: string; statusCode?: number } })
      .options;
  }
  assert.fail('the guard let the request through');
}

/** A signed-out guest: this is what an anonymous request's read answers. */
const signedOut = async () => null;

for (const path of [
  '/settings',
  '/settings/profile',
  '/settings/apikeys?tab=keys',
  '/admin',
  '/admin/users',
  '/agent',
  '/agent/42',
]) {
  test(`${path}: a signed-out request is redirected to /sign-in`, async () => {
    const options = await redirectOf(requireSession(at(path), signedOut));
    // 302, not a rendered redirect: the response is the redirect, so no shell
    // is sent to a visitor who is not signed in.
    assert.equal(options?.statusCode, 302);
    assert.equal(options?.href, signInHref(path));
    assert.ok(
      options?.href?.startsWith('/sign-in?callbackUrl='),
      'sign-in must be able to send the user back'
    );
  });
}

for (const path of ['/settings', '/admin/users', '/agent/42']) {
  test(`${path}: a signed-in request passes with the session as context`, async () => {
    const context = await requireSession(at(path), async () => USER);
    assert.deepEqual(context, { session: USER });
  });
}

test('the session is read per request, not remembered between them', async () => {
  // The first request is signed in; the second must not inherit that answer.
  assert.deepEqual(await requireSession(at('/settings'), async () => USER), {
    session: USER,
  });
  const options = await redirectOf(requireSession(at('/settings'), signedOut));
  assert.equal(options?.statusCode, 302);
});

test('the guard does not run for /sign-in or the public pages', async () => {
  let reads = 0;
  const read = async () => {
    reads += 1;
    return null;
  };

  for (const path of [
    '/sign-in',
    '/sign-up',
    '/redeem-invite',
    '/verify-email',
    '/',
    '/pricing',
    '/blog/hello-world',
    '/guest-post',
    '/oauth/authorize',
    '/ads.txt',
  ]) {
    assert.equal(isGuardedPath(path), false, path);
    assert.equal(await requireSession(at(path), read), undefined, path);
  }
  // Not merely "no redirect": the session was never fetched, so a public page
  // costs no auth round trip.
  assert.equal(reads, 0);
});

test('only whole path segments are guarded', () => {
  for (const path of ['/settingsx', '/adminer', '/agents']) {
    assert.equal(isGuardedPath(path), false, path);
  }
  for (const path of ['/settings', '/admin', '/agent']) {
    assert.equal(isGuardedPath(path), true, path);
  }
});

test('the root route mounts the guard', () => {
  // A guard nothing calls is the defect this lane exists to close. The root
  // route cannot be imported here (it imports fonts and the global stylesheet),
  // so the one line that wires it is checked at the source.
  const root = readFileSync('src/routes/__root.tsx', 'utf8');
  assert.match(root, /beforeLoad:\s*requireSession/);
  assert.match(root, /from ['"]@\/lib\/route-guard['"]/);
});
