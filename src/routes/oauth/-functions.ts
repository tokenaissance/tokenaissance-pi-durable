/**
 * Server functions for the OAuth consent and device pages.
 *
 * Every function re-checks the session and re-validates its input server-side:
 * the loader guards and client-side checks are UX, not security. Browser POSTs
 * must be same-origin. Server-only modules are imported inside the handlers so
 * they never reach the client bundle.
 */
import { createServerFn } from '@tanstack/react-start';

import {
  authorizeContextSchema,
  authorizeDecisionSchema,
  deviceDecisionSchema,
  deviceLookupSchema,
} from './-schemas';

export interface OAuthSessionUser {
  id: string;
  email: string;
  name: string | null;
}

export type AuthorizeView =
  | {
      status: 'ready';
      client: { clientId: string; name: string };
      scopes: string[];
    }
  | { status: 'invalid'; message: string }
  | { status: 'redirect'; url: string };

export type AuthorizeDecisionResult =
  | { status: 'redirect'; url: string }
  | { status: 'unauthenticated' }
  | { status: 'error'; message: string };

export type DeviceRequestView =
  | { status: 'empty' }
  | { status: 'invalid' }
  | {
      status: 'pending';
      userCode: string;
      clientName: string;
      scopes: string[];
    }
  | { status: 'approved' }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'used' };

export type DeviceDecisionResult =
  | { status: 'approved' }
  | { status: 'denied' }
  | { status: 'unauthenticated' }
  | { status: 'error'; message: string };

/** Where /sign-in should send the user back to after they log in. */
export function signInHref(returnTo: string): string {
  return `/sign-in?redirect=${encodeURIComponent(returnTo)}`;
}

/** Append the OAuth response parameters to a registered redirect URI. */
function callbackUrl(
  redirectUri: string,
  values: Record<string, string | null>
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) {
    if (value) url.searchParams.set(key, value);
  }
  return url.toString();
}

const USER_CODE_RE = /^[A-Z2-9]{4,16}$/;

export const getOAuthSession = createServerFn({ method: 'GET' }).handler(
  async (): Promise<OAuthSessionUser | null> => {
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

/**
 * Validate GET /oauth/authorize against the registered client.
 *
 * An unknown client or a redirect_uri that is not an exact registered match
 * renders an error page — never a redirect, which would be an open redirect.
 * Every other failure is returned as the RFC 6749 error redirect back to the
 * (already trusted) redirect_uri.
 */
export const getAuthorizeContext = createServerFn({ method: 'GET' })
  .inputValidator(authorizeContextSchema)
  .handler(async ({ data }): Promise<AuthorizeView> => {
    const { splitScopes, scopesAllowed } =
      await import('@/server/oauth/domain');
    const { oauthDeps } = await import('@/server/oauth/deps');

    const client = await oauthDeps().repos.clients.findByClientId(
      data.client_id
    );
    if (!client) {
      return {
        status: 'invalid',
        message:
          'This application is not registered on this server. Check the client_id and try again.',
      };
    }
    if (
      !data.redirect_uri ||
      !client.redirectUris.includes(data.redirect_uri)
    ) {
      return {
        status: 'invalid',
        message:
          'The redirect_uri is not one this application registered. The request was not sent back to the application.',
      };
    }

    const state = data.state || null;
    const fail = (code: string, message: string): AuthorizeView => {
      try {
        return {
          status: 'redirect',
          url: callbackUrl(data.redirect_uri, {
            error: code,
            error_description: message,
            state,
          }),
        };
      } catch {
        return { status: 'invalid', message };
      }
    };

    if (data.response_type !== 'code')
      return fail(
        'unsupported_response_type',
        'Only response_type=code is supported'
      );
    if (!client.grantTypes.includes('authorization_code'))
      return fail(
        'unauthorized_client',
        'This application may not use the authorization code grant'
      );
    if ((data.code_challenge_method || 'S256') !== 'S256')
      return fail(
        'invalid_request',
        'Only code_challenge_method=S256 is supported'
      );
    if (
      !data.code_challenge ||
      data.code_challenge.length < 43 ||
      data.code_challenge.length > 128
    )
      return fail('invalid_request', 'A PKCE code_challenge is required');

    const requested = splitScopes(data.scope);
    const scopes = requested.length > 0 ? requested : client.scopes;
    if (scopes.length === 0)
      return fail('invalid_scope', 'At least one scope must be requested');
    if (!scopesAllowed(scopes, client.scopes))
      return fail(
        'invalid_scope',
        'Requested scope is not allowed for this application'
      );

    return {
      status: 'ready',
      client: { clientId: client.clientId, name: client.name },
      scopes,
    };
  });

/**
 * Approve or deny a consent decision. Records consent and issues the one-time
 * authorization code on approve; on deny, answers access_denied to the client.
 */
export const submitAuthorizeDecision = createServerFn({ method: 'POST' })
  .inputValidator(authorizeDecisionSchema)
  .handler(async ({ data }): Promise<AuthorizeDecisionResult> => {
    const { getRequest } = await import('@tanstack/react-start/server');
    const request = getRequest();
    const { isSameOriginRequest } = await import('@/server/oauth/http');
    if (!isSameOriginRequest(request))
      return { status: 'error', message: 'Cross-origin request rejected' };

    const { getAuth } = await import('@/core/auth');
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });
    if (!session?.user) return { status: 'unauthenticated' };

    const { OAuthError, scopesAllowed, splitScopes } =
      await import('@/server/oauth/domain');
    const { oauthDeps } = await import('@/server/oauth/deps');
    const { authorize } = await import('@/server/oauth/use-cases');
    const deps = oauthDeps();

    // Re-validate everything: the client could post anything.
    const client = await deps.repos.clients.findByClientId(data.client_id);
    if (!client) return { status: 'error', message: 'Unknown client_id' };
    if (!client.redirectUris.includes(data.redirect_uri))
      return { status: 'error', message: 'redirect_uri is not registered' };
    if (!client.grantTypes.includes('authorization_code'))
      return {
        status: 'error',
        message: 'Client may not use the authorization code grant',
      };
    if (data.response_type !== 'code')
      return {
        status: 'error',
        message: 'Only response_type=code is supported',
      };
    if (
      (data.code_challenge_method || 'S256') !== 'S256' ||
      !data.code_challenge ||
      data.code_challenge.length < 43 ||
      data.code_challenge.length > 128
    )
      return {
        status: 'error',
        message: 'A PKCE code_challenge (S256) is required',
      };
    const requested = splitScopes(data.scope);
    const scopes = requested.length > 0 ? requested : client.scopes;
    if (scopes.length === 0 || !scopesAllowed(scopes, client.scopes))
      return {
        status: 'error',
        message: 'Requested scope is not allowed for this application',
      };

    const state = data.state || null;
    if (data.decision !== 'approve') {
      return {
        status: 'redirect',
        url: callbackUrl(data.redirect_uri, {
          error: 'access_denied',
          error_description: 'The user denied the request',
          state,
        }),
      };
    }

    try {
      await deps.repos.consents.record(
        session.user.id,
        client.clientId,
        scopes
      );
      const result = await authorize(deps, {
        clientId: client.clientId,
        redirectUri: data.redirect_uri,
        scope: scopes.join(' '),
        state,
        codeChallenge: data.code_challenge,
        codeChallengeMethod: 'S256',
        userId: session.user.id,
      });
      return {
        status: 'redirect',
        url: callbackUrl(result.redirectUri, {
          code: result.code,
          state: result.state,
        }),
      };
    } catch (error) {
      if (error instanceof OAuthError)
        return { status: 'error', message: error.message };
      throw error;
    }
  });

/** Client/scopes behind a prefilled device code, so consent can be informed. */
export const getDeviceRequest = createServerFn({ method: 'GET' })
  .inputValidator(deviceLookupSchema)
  .handler(async ({ data }): Promise<DeviceRequestView> => {
    const code = (data.user_code ?? '').trim().toUpperCase();
    if (!code) return { status: 'empty' };
    if (!USER_CODE_RE.test(code)) return { status: 'invalid' };

    // The page guard is not a server boundary: this server function is
    // callable directly, so require a session before revealing client/scopes.
    const session = await getOAuthSession();
    if (!session) return { status: 'empty' };

    const { oauthDeps } = await import('@/server/oauth/deps');
    const { splitScopes } = await import('@/server/oauth/domain');
    const deps = oauthDeps();
    const record = await deps.repos.devices.findByUserCode(code);
    if (!record) return { status: 'invalid' };
    if (record.expiresAt <= deps.clock.now()) return { status: 'expired' };
    if (record.status === 'consumed') return { status: 'used' };
    if (record.status === 'approved') return { status: 'approved' };
    if (record.status === 'denied') return { status: 'denied' };

    const client = await deps.repos.clients.findByClientId(record.clientId);
    return {
      status: 'pending',
      userCode: code,
      clientName: client?.name ?? 'An application',
      scopes: splitScopes(record.scope),
    };
  });

/** Approve or deny a pending device code for the signed-in user. */
export const submitDeviceDecision = createServerFn({ method: 'POST' })
  .inputValidator(deviceDecisionSchema)
  .handler(async ({ data }): Promise<DeviceDecisionResult> => {
    const { getRequest } = await import('@tanstack/react-start/server');
    const request = getRequest();
    const { isSameOriginRequest } = await import('@/server/oauth/http');
    if (!isSameOriginRequest(request))
      return { status: 'error', message: 'Cross-origin request rejected' };

    const { getAuth } = await import('@/core/auth');
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });
    if (!session?.user) return { status: 'unauthenticated' };

    const code = data.user_code;
    if (!USER_CODE_RE.test(code))
      return {
        status: 'error',
        message:
          'That code does not look right. Check the code shown by your agent.',
      };

    const { OAuthError } = await import('@/server/oauth/domain');
    const { oauthDeps } = await import('@/server/oauth/deps');
    const { approveDevice, denyDevice } =
      await import('@/server/oauth/use-cases');
    const deps = oauthDeps();
    const record = await deps.repos.devices.findByUserCode(code);
    if (!record)
      return {
        status: 'error',
        message: 'That code is not valid. Check the code shown by your agent.',
      };
    if (record.expiresAt <= deps.clock.now() || record.status === 'consumed')
      return {
        status: 'error',
        message: 'That code has expired. Ask your agent for a new one.',
      };
    if (record.status !== 'pending')
      return {
        status: 'error',
        message: `That code was already ${record.status}.`,
      };

    try {
      if (data.decision === 'approve') {
        await approveDevice(deps, { userCode: code, userId: session.user.id });
        return { status: 'approved' };
      }
      await denyDevice(deps, code);
      return { status: 'denied' };
    } catch (error) {
      if (error instanceof OAuthError)
        return { status: 'error', message: error.message };
      throw error;
    }
  });
