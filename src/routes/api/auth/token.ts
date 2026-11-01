import { createFileRoute } from '@tanstack/react-router';

import { getAuth, getAuthCookiePrefix } from '@/core/auth';
import { respData, respErr } from '@/lib/resp';

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) out[name] = decodeURIComponent(value);
  }
  return out;
}

/** How the route learns the caller's session; injectable for the test. */
type SessionLookup = (request: Request) => Promise<{ user?: unknown } | null>;

const lookupSession: SessionLookup = (request) =>
  getAuth().api.getSession({ headers: request.headers });

/**
 * No answer from this route may be cached, success or failure.
 *
 * The body can carry a live session token (the one credential-shaped response
 * in the app), so `no-store` keeps it out of every cache and `Vary: Cookie`
 * stops a shared cache from answering one user with another user's response.
 */
function noStore(response: Response): Response {
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Vary', 'Cookie');
  return response;
}

/**
 * The route's answer, with the session lookup as a parameter.
 *
 * Exported so a test can drive both the success and the failure shape without
 * a database; `GET` is the framework wiring plus the default lookup.
 */
export async function handleTokenRequest(
  request: Request,
  lookup: SessionLookup = lookupSession
): Promise<Response> {
  let response: Response;
  try {
    const session = await lookup(request);
    if (!session?.user) {
      response = respErr('Unauthorized');
    } else {
      const cookies = parseCookies(request.headers.get('cookie'));
      // Cookie name varies: __Secure- prefix when using HTTPS
      const baseName = `${getAuthCookiePrefix()}.session_token`;
      const cookieName =
        `__Secure-${baseName}` in cookies ? `__Secure-${baseName}` : baseName;
      const token = cookies[cookieName];
      response = token
        ? respData({ token, cookieName })
        : respErr('No session token found');
    }
  } catch (error: any) {
    response = respErr(error.message || 'Internal error');
  }
  return noStore(response);
}

/**
 * GET /api/auth/token
 *
 * Returns the current session token for the logged-in user.
 * Used by the auth-callback page to pass the token to the desktop client
 * via custom protocol URL (her://auth/callback?token=xxx).
 */
async function GET({ request }: { request: Request }) {
  return handleTokenRequest(request);
}

export const Route = createFileRoute('/api/auth/token')({
  server: {
    handlers: { GET },
  },
});
