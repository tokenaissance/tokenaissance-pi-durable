// The one credential-bearing response must not be cacheable.
//
// `GET` is the framework wiring; `handleTokenRequest` is the whole answer with
// the session lookup as a parameter, so both the success and the failure shape
// can be driven without a database. The headers are set in one place at the end
// of that function, which is what these assertions pin: a single early return
// that skipped them would fail here.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { Route, handleTokenRequest } =
  await import('../src/routes/api/auth/token');
const { getAuthCookiePrefix } = await import('../src/core/auth');

const tokenRequest = (cookie?: string): Request =>
  new Request('http://localhost/api/auth/token', {
    headers: cookie ? { cookie } : {},
  });

const signedIn = async () => ({ user: { id: 'user-1' } });
const signedOut = async () => null;

/** Every answer, success or failure, must say: do not cache me. */
function assertPrivate(response: Response): void {
  assert.equal(
    response.headers.get('cache-control'),
    'no-store',
    'a token response must not be stored by any cache'
  );
  assert.equal(
    response.headers.get('vary'),
    'Cookie',
    'a shared cache must key this answer on the cookie'
  );
}

test('the success response carries no-store and Vary: Cookie', async () => {
  const cookie = `${getAuthCookiePrefix()}.session_token=token-value`;
  const response = await handleTokenRequest(tokenRequest(cookie), signedIn);

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    code: number;
    data?: { token?: string; cookieName?: string };
  };
  assert.equal(body.code, 0);
  assert.equal(body.data?.token, 'token-value');
  assertPrivate(response);
});

test('a failure response carries the same headers', async () => {
  // Signed out: the route refuses, and the refusal is still not cacheable.
  const unauthorized = await handleTokenRequest(tokenRequest(), signedOut);
  assert.equal(((await unauthorized.json()) as { code: number }).code, -1);
  assertPrivate(unauthorized);

  // Signed in but no session cookie: the other failure branch.
  const missing = await handleTokenRequest(tokenRequest(), signedIn);
  assert.match(JSON.stringify(await missing.json()), /No session token found/);
  assertPrivate(missing);
});

test('the route itself answers with those headers', async () => {
  const GET = (
    Route.options as unknown as {
      server: {
        handlers: { GET: (ctx: { request: Request }) => Promise<Response> };
      };
    }
  ).server.handlers.GET;
  assert.equal(typeof GET, 'function');

  // The real lookup runs (and returns no session without a cookie), which makes
  // this the route's own failure path rather than a second copy of the handler.
  const response = await GET({ request: tokenRequest() });
  assertPrivate(response);
});
