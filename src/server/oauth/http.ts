/**
 * OAuth HTTP adapter: `/api/oauth/token`, `/api/oauth/device_authorization`,
 * `/api/oauth/revoke`.
 *
 * These endpoints serve machine clients (desktop harness, cloud agent, CI), not
 * browsers: responses are JSON with `cache-control: no-store`, failures use the
 * RFC 6749 error shape, and a browser form POST from another origin is rejected.
 * The human consent/device pages are TanStack routes under `src/routes/oauth/`,
 * not server-rendered HTML.
 */
import { envConfigs } from '@/config';

import { oauthDeps } from './deps';
import { OAuthError, splitScopes } from './domain';
import {
  clientCredentials,
  deviceAuthorization,
  exchangeCode,
  exchangeForLore,
  pollDeviceCode,
  refresh,
  revokeRefresh,
  type TokenResponse,
} from './use-cases';

const NO_STORE = {
  'cache-control': 'no-store',
  pragma: 'no-cache',
} as const;

const URLENCODED = 'application/x-www-form-urlencoded';
const JSON_TYPE = 'application/json';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

/**
 * Same-origin check for requests a browser may send.
 *
 * Non-browser callers (CLI, device flow, server-to-server) send no `Origin`.
 * A browser only sends one on POST, so a mismatch here is either a cross-origin
 * form POST (CSRF) or a client we did not intend to serve from a page. Also used
 * by the consent/device server functions, which is where the real browser forms
 * live.
 */
export function isSameOriginRequest(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  if (origin === 'null') return false;
  const allowed = new Set<string>();
  try {
    allowed.add(new URL(request.url).origin);
  } catch {
    // A malformed URL can never match a browser origin.
  }
  if (envConfigs.app_url) {
    try {
      allowed.add(new URL(envConfigs.app_url).origin);
    } catch {
      // Configured app URL is not a valid absolute URL; ignore it.
    }
  }
  return allowed.has(origin);
}

function assertSameOrigin(request: Request): void {
  if (!isSameOriginRequest(request))
    throw new OAuthError(
      'invalid_request',
      403,
      'cross-origin request rejected'
    );
}

function errorResponse(error: unknown): Response {
  if (error instanceof OAuthError) {
    const body: Record<string, string> = { error: error.code };
    if (error.message && error.message !== error.code)
      body.error_description = error.message;
    return Response.json(body, { status: error.status, headers: NO_STORE });
  }
  console.error('oauth error', error);
  return Response.json(
    { error: 'server_error' },
    { status: 500, headers: NO_STORE }
  );
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  return '';
}

/** OAuth parameters arrive as an urlencoded form (RFC 6749) or a JSON object. */
async function readParams(request: Request): Promise<Record<string, string>> {
  const contentType = (request.headers.get('content-type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (contentType === JSON_TYPE) {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new OAuthError(
        'invalid_request',
        400,
        'request body is not valid JSON'
      );
    }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new OAuthError(
        'invalid_request',
        400,
        'request body must be a JSON object'
      );
    return Object.fromEntries(
      Object.entries(body as Record<string, unknown>).map(([key, value]) => [
        key,
        asString(value),
      ])
    );
  }
  if (contentType === URLENCODED) {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      throw new OAuthError(
        'invalid_request',
        400,
        'request body is not valid form data'
      );
    }
    const params: Record<string, string> = {};
    for (const [key, value] of form.entries()) {
      if (typeof value === 'string') params[key] = value;
    }
    return params;
  }
  throw new OAuthError(
    'invalid_request',
    400,
    'content-type must be application/x-www-form-urlencoded or application/json'
  );
}

function required(params: Record<string, string>, name: string): string {
  const value = params[name];
  if (!value) throw new OAuthError('invalid_request', 400, `missing ${name}`);
  return value;
}

/**
 * Scope the subject token must carry for an RFC 8693 exchange. A client that
 * asks for neither scope gets the use case's default (lore:write); asking for
 * lore:read only is a request for the read-only lore JWT.
 */
function requiredReadScope(scope: string | undefined): string | undefined {
  const requested = splitScopes(scope);
  if (requested.length === 0) return undefined;
  return requested.includes('lore:write') ? 'lore:write' : 'lore:read';
}

export async function handleOAuthToken(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const params = await readParams(request);
    const deps = oauthDeps();
    const grant = params.grant_type || '';
    if (!grant)
      throw new OAuthError('invalid_request', 400, 'missing grant_type');

    let result: TokenResponse;
    if (grant === 'authorization_code') {
      result = await exchangeCode(deps, {
        code: required(params, 'code'),
        clientId: required(params, 'client_id'),
        clientSecret: params.client_secret || null,
        redirectUri: params.redirect_uri || null,
        codeVerifier: params.code_verifier || null,
      });
    } else if (grant === 'refresh_token') {
      result = await refresh(deps, {
        refreshToken: required(params, 'refresh_token'),
        clientId: required(params, 'client_id'),
        clientSecret: params.client_secret || null,
      });
    } else if (grant === 'client_credentials') {
      result = await clientCredentials(deps, {
        clientId: required(params, 'client_id'),
        clientSecret: params.client_secret || null,
        scope: params.scope || null,
      });
    } else if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
      result = await pollDeviceCode(deps, {
        deviceCode: required(params, 'device_code'),
        clientId: required(params, 'client_id'),
      });
    } else if (grant === 'urn:ietf:params:oauth:grant-type:token-exchange') {
      const subjectToken = required(params, 'subject_token');
      const subjectTokenType = params.subject_token_type;
      if (subjectTokenType && subjectTokenType !== ACCESS_TOKEN_TYPE)
        throw new OAuthError(
          'invalid_request',
          400,
          'unsupported subject_token_type; use urn:ietf:params:oauth:token-type:access_token'
        );
      const exchanged = await exchangeForLore(deps, {
        accessToken: subjectToken,
        requiredScope: requiredReadScope(params.scope),
      });
      const expiresIn = Math.max(
        1,
        Math.floor(
          (new Date(exchanged.expires_at).getTime() - Date.now()) / 1000
        )
      );
      return Response.json(
        {
          access_token: exchanged.token,
          issued_token_type: ACCESS_TOKEN_TYPE,
          token_type: 'Bearer',
          expires_in: expiresIn,
          scope: params.scope || 'lore:write',
        },
        { headers: NO_STORE }
      );
    } else {
      throw new OAuthError(
        'unsupported_grant_type',
        400,
        `unsupported grant_type ${grant}`
      );
    }
    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function handleDeviceAuthorization(
  request: Request
): Promise<Response> {
  try {
    assertSameOrigin(request);
    const params = await readParams(request);
    const clientId = required(params, 'client_id');
    const deps = oauthDeps();
    // This authorization server currently supports public device clients
    // only. RFC 8628 does define client authentication for confidential
    // clients; that variant is not implemented here, so those clients use
    // client_credentials or PKCE instead.
    const client = await deps.repos.clients.findByClientId(clientId);
    if (!client) throw new OAuthError('invalid_client', 401);
    if (!client.public)
      throw new OAuthError(
        'unauthorized_client',
        400,
        'device flow requires a public client'
      );
    const result = await deviceAuthorization(deps, {
      clientId: client.clientId,
      scope: params.scope || null,
    });
    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}

/**
 * RFC 7009 revocation. Unknown or already-revoked tokens still answer 200: an
 * error would tell a caller whether a token exists.
 */
export async function handleRevoke(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const params = await readParams(request);
    const token = required(params, 'token');
    await revokeRefresh(oauthDeps(), token);
    return new Response(null, { status: 200, headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}

export function oauthAuthorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    // The machine endpoints live under /api/oauth so they never collide with
    // the TanStack page routes; discovery must name the paths that exist.
    token_endpoint: `${issuer}/api/oauth/token`,
    device_authorization_endpoint: `${issuer}/api/oauth/device_authorization`,
    revocation_endpoint: `${issuer}/api/oauth/revoke`,
    jwks_uri: `${issuer}/.well-known/jwks.json`,
    response_types_supported: ['code'],
    grant_types_supported: [
      'authorization_code',
      'refresh_token',
      'client_credentials',
      'urn:ietf:params:oauth:grant-type:device_code',
      'urn:ietf:params:oauth:grant-type:token-exchange',
    ],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    scopes_supported: ['lore:read', 'lore:write'],
  };
}
