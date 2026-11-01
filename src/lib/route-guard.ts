/**
 * The server-side sign-in gate for the signed-in areas.
 *
 * `/settings`, `/admin` and `/agent` used to bounce a signed-out visitor from a
 * `useEffect` in the app shell: the request itself was answered with 200 and the
 * shell, and the user only learned they were signed out after hydration. This
 * runs in `beforeLoad`, which the router evaluates before any match renders —
 * on the server for the first request (so the answer is a 302 with a
 * `Location`) and before the match mounts on a client navigation.
 *
 * It is a UX and data-loading policy, not the security boundary: every API
 * route still checks the session itself (`respErr('Unauthorized')`), and
 * nothing here is cached across requests — `getSessionUser` reads the session of
 * the request being served, so one visitor's session can never become the next
 * one's.
 */
import { redirect } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';

export interface SessionUser {
  id: string;
  email: string;
  name: string | null;
}

/**
 * The one server-side session read.
 *
 * Server-only modules are imported inside the handler so neither drizzle nor
 * better-auth reaches the client bundle. `getRequest()` is the request being
 * served — that is what keeps the read per-request instead of per-isolate, and
 * why this function takes no cache.
 */
export const getSessionUser = createServerFn({ method: 'GET' }).handler(
  async (): Promise<SessionUser | null> => {
    const { getRequest } = await import('@tanstack/react-start/server');
    const { getAuth } = await import('@/core/auth');
    const session = await getAuth().api.getSession({
      headers: getRequest().headers,
    });
    if (!session?.user) return null;
    return {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name ?? null,
    };
  }
);

/** The path prefixes that require a session. Children are covered by prefix. */
export const GUARDED_PREFIXES = ['/settings', '/admin', '/agent'] as const;

/** Where `/sign-in` sends the user back to after they log in. */
export function signInHref(returnTo: string): string {
  return `/sign-in?callbackUrl=${encodeURIComponent(returnTo)}`;
}

/**
 * Whether this path belongs to one of the signed-in areas.
 *
 * Boundary-checked: `/settingsx` is not `/settings`, and neither is `/adminer`.
 */
export function isGuardedPath(pathname: string): boolean {
  return GUARDED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

/** What `beforeLoad` is given, narrowed to what the gate reads. */
export interface GuardLocation {
  /** Locale-free path (`src/router.tsx` de-localizes before matching). */
  pathname: string;
  /** Path plus search and hash: what sign-in returns the user to. */
  href: string;
}

/**
 * The root route's `beforeLoad`: the one place the gate is mounted.
 *
 * A public path returns before the session read, so `/sign-in`, `/`, `/pricing`
 * and the rest never pay for a session lookup — and the test asserts that no
 * read happens.
 *
 * `read` is a parameter so the test can drive the guard without a live request;
 * the router always uses the default.
 */
export async function requireSession(
  { location }: { location: GuardLocation },
  read: () => Promise<SessionUser | null> = getSessionUser
): Promise<{ session: SessionUser } | undefined> {
  if (!isGuardedPath(location.pathname)) return;
  const session = await read();
  if (!session) {
    throw redirect({ href: signInHref(location.href), statusCode: 302 });
  }
  return { session };
}
