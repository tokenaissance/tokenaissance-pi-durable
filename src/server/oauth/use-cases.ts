import {
  OAuthError,
  scopesAllowed,
  splitScopes,
  type Audience,
  type OAuthClient,
  type TokenClaims,
} from './domain';
import type { OAuthDeps } from './ports';

export type { OAuthDeps } from './ports';

/** Authorization codes are single-use and short-lived. */
const CODE_TTL = 600;
/** RFC 8628 recommends the device code stay valid for a few minutes. */
const DEVICE_TTL = 600;
const DEVICE_POLL_INTERVAL = 5;

const REFRESH_TTL = 30 * 24 * 60 * 60;
/** A lost-response retry inside this window keeps the family alive. */
const REFRESH_REPLAY_GRACE_SECONDS = 30;

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/**
 * 8 chars, no look-alikes (no 0/O, 1/I/L). 32 symbols ⇒ 40 bits, enough to
 * guess-proof a code that lives ten minutes and is rate-limited by polling.
 */
const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const USER_CODE_LENGTH = 8;
const USER_CODE_ATTEMPTS = 10;

function assertClient(client: OAuthClient | null): OAuthClient {
  if (!client) throw new OAuthError('invalid_client', 401);
  return client;
}

function assertRedirect(client: OAuthClient, redirectUri: string): void {
  if (!client.redirectUris.includes(redirectUri))
    throw new OAuthError(
      'invalid_request',
      400,
      'redirect_uri is not registered'
    );
}

function assertGrant(client: OAuthClient, grant: string): void {
  if (!client.grantTypes.includes(grant))
    throw new OAuthError(
      'unauthorized_client',
      400,
      `grant ${grant} not allowed`
    );
}

/** Requested scopes must be a subset of the client's registered scopes. */
function requestedScopes(client: OAuthClient, scope?: string | null): string[] {
  const requested = splitScopes(scope);
  const scopes = requested.length > 0 ? requested : client.scopes;
  if (!scopesAllowed(scopes, client.scopes))
    throw new OAuthError(
      'invalid_scope',
      400,
      'scope is not allowed for this client'
    );
  return scopes;
}

async function verifyClientSecret(
  deps: OAuthDeps,
  client: OAuthClient,
  clientSecret?: string | null
): Promise<void> {
  if (client.public) return;
  if (!clientSecret || !client.clientSecretHash)
    throw new OAuthError('invalid_client', 401);
  const hash = await deps.secrets.sha256(clientSecret);
  if (!deps.secrets.equals(hash, client.clientSecretHash))
    throw new OAuthError('invalid_client', 401);
}

async function authenticateClient(
  deps: OAuthDeps,
  clientId: string,
  clientSecret?: string | null
): Promise<OAuthClient> {
  const client = assertClient(
    await deps.repos.clients.findByClientId(clientId)
  );
  await verifyClientSecret(deps, client, clientSecret);
  return client;
}

/** PKCE S256: `base64url(SHA-256(code_verifier)) === code_challenge`. */
async function assertPkce(
  deps: OAuthDeps,
  verifier: string | undefined,
  challenge: string
): Promise<void> {
  if (!verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))
    throw new OAuthError('invalid_grant', 400, 'code_verifier is required');
  const hash = await deps.secrets.sha256(verifier);
  if (!deps.secrets.equals(hash, challenge))
    throw new OAuthError('invalid_grant', 400, 'PKCE verification failed');
}

/** Does the token's scope grant `needed`? `lore:write` implies `lore:read`. */
function scopeSatisfies(scopes: string[], needed: string): boolean {
  if (scopes.includes(needed) || scopes.includes('vcs.auth')) return true;
  return needed === 'lore:read' && scopes.includes('lore:write');
}

export async function authorize(
  deps: OAuthDeps,
  input: {
    clientId: string;
    redirectUri: string;
    scope?: string | null;
    state?: string | null;
    codeChallenge: string;
    codeChallengeMethod?: string | null;
    userId: string;
    audience?: Audience;
  }
): Promise<{
  code: string;
  expiresAt: number;
  redirectUri: string;
  state: string | null;
}> {
  const client = assertClient(
    await deps.repos.clients.findByClientId(input.clientId)
  );
  assertGrant(client, 'authorization_code');
  assertRedirect(client, input.redirectUri);
  if ((input.codeChallengeMethod || 'S256') !== 'S256')
    throw new OAuthError('invalid_request', 400, 'only S256 PKCE is supported');
  if (!input.codeChallenge)
    throw new OAuthError('invalid_request', 400, 'code_challenge is required');
  if (input.audience && input.audience !== 'mcp')
    throw new OAuthError(
      'invalid_request',
      400,
      'user tokens are audience mcp'
    );
  const scopes = requestedScopes(client, input.scope);
  const now = deps.clock.now();
  const code = deps.secrets.random(32);
  const codeHash = await deps.secrets.sha256(code);
  const expiresAt = now + CODE_TTL;
  await deps.repos.codes.create({
    id: deps.secrets.random(16),
    codeHash,
    clientId: client.clientId,
    userId: input.userId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    codeChallengeMethod: 'S256',
    scope: scopes.join(' '),
    audience: 'mcp',
    expiresAt,
  });
  return {
    code,
    expiresAt,
    redirectUri: input.redirectUri,
    state: input.state ?? null,
  };
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token?: string;
  scope: string;
}

async function issueRefresh(
  deps: OAuthDeps,
  input: {
    clientId: string;
    userId: string;
    scope: string;
    audience: Audience;
    /** The `env` claim of the access token this refresh token accompanies. */
    env: string;
    now: number;
    rotatedFrom: string | null;
  }
): Promise<string> {
  const refreshToken = deps.secrets.random(32);
  const refreshHash = await deps.secrets.sha256(refreshToken);
  await deps.repos.refresh.create({
    id: deps.secrets.random(16),
    refreshHash,
    clientId: input.clientId,
    userId: input.userId,
    scope: input.scope,
    audience: input.audience,
    env: input.env,
    expiresAt: input.now + REFRESH_TTL,
    revokedAt: null,
    rotatedFrom: input.rotatedFrom,
  });
  return refreshToken;
}

export async function exchangeCode(
  deps: OAuthDeps,
  input: {
    code: string;
    clientId: string;
    clientSecret?: string | null;
    redirectUri?: string | null;
    codeVerifier?: string | null;
  }
): Promise<TokenResponse> {
  const client = await authenticateClient(
    deps,
    input.clientId,
    input.clientSecret
  );
  assertGrant(client, 'authorization_code');
  const now = deps.clock.now();
  const codeHash = await deps.secrets.sha256(input.code || '');
  // Consume first: a code is one-shot even when the rest of the exchange fails.
  const code = await deps.repos.codes.consume(codeHash, now);
  if (!code)
    throw new OAuthError('invalid_grant', 400, 'code is invalid or expired');
  if (code.clientId !== client.clientId)
    throw new OAuthError(
      'invalid_grant',
      400,
      'code was issued to another client'
    );
  if (!input.redirectUri || input.redirectUri !== code.redirectUri)
    throw new OAuthError('invalid_grant', 400, 'redirect_uri mismatch');
  await assertPkce(deps, input.codeVerifier ?? undefined, code.codeChallenge);

  const access = await deps.signer.signAccess({
    sub: code.userId,
    azp: client.clientId,
    scope: code.scope,
    aud: code.audience,
  });
  const refreshToken = await issueRefresh(deps, {
    clientId: client.clientId,
    userId: code.userId,
    scope: code.scope,
    audience: code.audience,
    env: access.claims.env,
    now,
    rotatedFrom: null,
  });
  return {
    access_token: access.token,
    token_type: 'Bearer',
    expires_in: Math.max(1, access.expiresAt - now),
    refresh_token: refreshToken,
    scope: code.scope,
  };
}

export async function refresh(
  deps: OAuthDeps,
  input: {
    refreshToken: string;
    clientId: string;
    clientSecret?: string | null;
  }
): Promise<TokenResponse> {
  const client = await authenticateClient(
    deps,
    input.clientId,
    input.clientSecret
  );
  const now = deps.clock.now();
  const hash = await deps.secrets.sha256(input.refreshToken || '');
  const record = await deps.repos.refresh.find(hash);
  if (!record || record.expiresAt <= now)
    throw new OAuthError(
      'invalid_grant',
      400,
      'refresh token is invalid or expired'
    );
  if (record.clientId !== client.clientId)
    throw new OAuthError(
      'invalid_grant',
      400,
      'refresh token was issued to another client'
    );
  if (record.revokedAt !== null) {
    // A client that lost the response may retry the old token seconds later.
    // Do not nuke the whole family for that transient race; a replay outside
    // the grace window is treated as token theft (RFC 9700).
    if (now - record.revokedAt > REFRESH_REPLAY_GRACE_SECONDS) {
      await deps.repos.refresh.revokeFamily(
        record.userId,
        client.clientId,
        now
      );
    }
    throw new OAuthError(
      'invalid_grant',
      400,
      'refresh token was already used'
    );
  }

  const access = await deps.signer.signAccess({
    sub: record.userId,
    azp: client.clientId,
    scope: record.scope,
    aud: record.audience,
  });
  const next = deps.secrets.random(32);
  const nextHash = await deps.secrets.sha256(next);
  const rotated = await deps.repos.refresh.rotate(
    record.id,
    {
      id: deps.secrets.random(16),
      refreshHash: nextHash,
      clientId: record.clientId,
      userId: record.userId,
      scope: record.scope,
      audience: record.audience,
      env: access.claims.env,
      expiresAt: now + REFRESH_TTL,
      revokedAt: null,
      rotatedFrom: record.id,
    },
    now
  );
  if (!rotated) {
    // RFC 9700: a replayed rotation is a breach signal. Revoke the family so
    // the thief and the legitimate holder must both re-authenticate.
    await deps.repos.refresh.revokeFamily(record.userId, client.clientId, now);
    throw new OAuthError(
      'invalid_grant',
      400,
      'refresh token was already used'
    );
  }
  return {
    access_token: access.token,
    token_type: 'Bearer',
    expires_in: Math.max(1, access.expiresAt - now),
    refresh_token: next,
    scope: record.scope,
  };
}

export async function clientCredentials(
  deps: OAuthDeps,
  input: {
    clientId: string;
    clientSecret?: string | null;
    scope?: string | null;
  }
): Promise<TokenResponse> {
  const client = assertClient(
    await deps.repos.clients.findByClientId(input.clientId)
  );
  if (client.public)
    throw new OAuthError(
      'unauthorized_client',
      400,
      'client_credentials needs a confidential client'
    );
  await verifyClientSecret(deps, client, input.clientSecret);
  assertGrant(client, 'client_credentials');
  if (!client.serviceAccountId)
    throw new OAuthError(
      'invalid_client',
      400,
      'client has no service account'
    );
  const scopes = requestedScopes(client, input.scope);
  const now = deps.clock.now();
  const access = await deps.signer.signAccess({
    sub: client.serviceAccountId,
    azp: client.clientId,
    scope: scopes.join(' '),
    aud: 'mcp',
  });
  return {
    access_token: access.token,
    token_type: 'Bearer',
    expires_in: Math.max(1, access.expiresAt - now),
    scope: scopes.join(' '),
  };
}

export async function deviceAuthorization(
  deps: OAuthDeps,
  input: { clientId: string; scope?: string | null }
): Promise<{
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}> {
  const client = assertClient(
    await deps.repos.clients.findByClientId(input.clientId)
  );
  assertGrant(client, DEVICE_GRANT);
  const issuer = deps.signer.issuer();
  if (!issuer)
    throw new OAuthError('server_error', 503, 'issuer is not configured');
  const scopes = requestedScopes(client, input.scope);
  const now = deps.clock.now();
  const deviceCode = deps.secrets.random(32);
  const deviceCodeHash = await deps.secrets.sha256(deviceCode);

  let userCode = '';
  for (
    let attempt = 0;
    attempt < USER_CODE_ATTEMPTS && !userCode;
    attempt += 1
  ) {
    const candidate = deps.secrets.randomString(
      USER_CODE_ALPHABET,
      USER_CODE_LENGTH
    );
    if (!(await deps.repos.devices.findByUserCode(candidate)))
      userCode = candidate;
  }
  if (!userCode)
    throw new OAuthError('server_error', 500, 'could not allocate user code');

  await deps.repos.devices.create({
    id: deps.secrets.random(16),
    deviceCodeHash,
    userCode,
    clientId: client.clientId,
    userId: null,
    scope: scopes.join(' '),
    audience: 'mcp',
    status: 'pending',
    expiresAt: now + DEVICE_TTL,
  });
  const base = `${issuer}/oauth/device`;
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: base,
    verification_uri_complete: `${base}?user_code=${encodeURIComponent(userCode)}`,
    expires_in: DEVICE_TTL,
    interval: DEVICE_POLL_INTERVAL,
  };
}

export async function approveDevice(
  deps: OAuthDeps,
  input: { userCode: string; userId: string }
): Promise<void> {
  const record = await deps.repos.devices.approve(
    input.userCode.trim().toUpperCase(),
    input.userId,
    deps.clock.now()
  );
  if (!record)
    throw new OAuthError(
      'invalid_grant',
      400,
      'device code is invalid or expired'
    );
}

export async function denyDevice(
  deps: OAuthDeps,
  userCode: string
): Promise<void> {
  const denied = await deps.repos.devices.deny(
    userCode.trim().toUpperCase(),
    deps.clock.now()
  );
  if (!denied)
    throw new OAuthError(
      'invalid_grant',
      400,
      'device code is invalid or expired'
    );
}

/**
 * RFC 8628 polling. Every status is handled explicitly: pending keeps the
 * client waiting, denied and expired are terminal, approved issues once.
 */
export async function pollDeviceCode(
  deps: OAuthDeps,
  input: { deviceCode: string; clientId: string }
): Promise<TokenResponse> {
  const client = assertClient(
    await deps.repos.clients.findByClientId(input.clientId)
  );
  assertGrant(client, DEVICE_GRANT);
  const now = deps.clock.now();
  const hash = await deps.secrets.sha256(input.deviceCode || '');
  const record = await deps.repos.devices.findByDeviceCode(hash);
  if (!record || record.clientId !== client.clientId)
    throw new OAuthError('invalid_grant', 400, 'device_code is invalid');
  if (record.expiresAt <= now) throw new OAuthError('expired_token', 400);

  // RFC 8628 §3.5: poll no faster than the advertised interval. The atomic
  // slot makes parallel polls compete; the loser gets slow_down and a larger
  // interval. Once approved, collection is not throttled.
  if (record.status === 'pending') {
    const interval = record.pollInterval ?? DEVICE_POLL_INTERVAL;
    const polled = await deps.repos.devices.markPolled(
      record.id,
      now,
      interval
    );
    if (!polled) {
      await deps.repos.devices.bumpPollInterval(record.id, interval);
      throw new OAuthError('slow_down', 400);
    }
  } else {
    await deps.repos.devices.markPolled(record.id, now, 0);
  }

  switch (record.status) {
    case 'pending':
      throw new OAuthError('authorization_pending', 400);
    case 'denied':
      throw new OAuthError('access_denied', 400);
    case 'consumed':
      throw new OAuthError(
        'invalid_grant',
        400,
        'device_code was already used'
      );
    case 'approved':
      break;
    default:
      throw new OAuthError('authorization_pending', 400);
  }
  if (!record.userId) throw new OAuthError('authorization_pending', 400);

  // Consume before signing so two concurrent polls cannot both mint a token.
  const consumed = await deps.repos.devices.markConsumed(record.id, now);
  if (!consumed)
    throw new OAuthError('invalid_grant', 400, 'device_code was already used');

  const access = await deps.signer.signAccess({
    sub: record.userId,
    azp: client.clientId,
    scope: record.scope,
    aud: record.audience,
  });
  const refreshToken = await issueRefresh(deps, {
    clientId: client.clientId,
    userId: record.userId,
    scope: record.scope,
    audience: record.audience,
    env: access.claims.env,
    now,
    rotatedFrom: null,
  });
  return {
    access_token: access.token,
    token_type: 'Bearer',
    expires_in: Math.max(1, access.expiresAt - now),
    refresh_token: refreshToken,
    scope: record.scope,
  };
}

/**
 * RFC 8693: trade an `aud=mcp` user/service token for the lore JWT. `sub`,
 * `azp` and `act` are preserved; permissions, `root_domains`, `env` and the
 * TTL come from the signer's configuration.
 */
const LORE_EXCHANGE_SCOPES = new Set(['lore:read', 'lore:write', 'vcs.auth']);

export async function exchangeForLore(
  deps: OAuthDeps,
  input: {
    accessToken: string;
    scope?: string;
    requiredScope?: string;
    clientId?: string;
    clientSecret?: string | null;
  }
): Promise<{
  token: string;
  token_type: 'Bearer';
  user_id: string;
  expires_at: string;
  auth_url: string;
  scope: string;
}> {
  const claims = await deps.signer.verify(input.accessToken);
  if (!claims) throw new OAuthError('invalid_token', 401);
  if (claims.aud !== 'mcp')
    throw new OAuthError('invalid_token', 401, 'wrong audience');
  if (input.clientId) {
    const client = await authenticateClient(
      deps,
      input.clientId,
      input.clientSecret
    );
    if (claims.azp !== client.clientId)
      throw new OAuthError(
        'invalid_client',
        401,
        'subject token was issued to another client'
      );
  }
  const subjectScopes = splitScopes(claims.scope);
  const needed =
    input.requiredScope ?? (input.scope ? undefined : 'lore:write');
  if (needed && !scopeSatisfies(subjectScopes, needed))
    throw new OAuthError('insufficient_scope', 403, `missing scope ${needed}`);

  const requested = splitScopes(input.scope);
  for (const scope of requested) {
    if (!LORE_EXCHANGE_SCOPES.has(scope))
      throw new OAuthError('invalid_scope', 400, `unsupported scope ${scope}`);
    if (!scopeSatisfies(subjectScopes, scope))
      throw new OAuthError(
        'invalid_scope',
        400,
        `requested scope ${scope} is not granted by the subject token`
      );
  }
  const issued = (requested.length > 0 ? requested : subjectScopes).filter(
    (scope) => LORE_EXCHANGE_SCOPES.has(scope)
  );
  if (issued.length === 0)
    throw new OAuthError('invalid_scope', 400, 'no scope to exchange');
  const scope = issued.join(' ');
  const lore = await deps.signer.signLore({
    sub: claims.sub,
    azp: claims.azp,
    scope,
    // The access token's client is the actor when no explicit delegation was
    // carried on the subject token. This makes `act` present for every lore
    // JWT instead of reserving a claim nothing populates.
    act: claims.act ?? { sub: claims.azp },
  });
  return {
    token: lore.token,
    token_type: 'Bearer',
    user_id: claims.sub,
    expires_at: new Date(lore.expiresAt * 1000).toISOString(),
    auth_url: deps.signer.issuer(),
    scope,
  };
}

export async function revokeRefresh(
  deps: OAuthDeps,
  refreshToken: string
): Promise<void> {
  const hash = await deps.secrets.sha256(refreshToken || '');
  await deps.repos.refresh.revoke(hash, deps.clock.now());
}

/** The MCP resource server's check: signature, `aud=mcp`, expiry. */
export async function verifyMcpToken(
  deps: OAuthDeps,
  token: string
): Promise<TokenClaims> {
  const claims = await deps.signer.verify(token);
  if (!claims) throw new OAuthError('invalid_token', 401);
  if (claims.aud !== 'mcp')
    throw new OAuthError('invalid_token', 401, 'wrong audience');
  if (!claims.exp || claims.exp <= deps.clock.now())
    throw new OAuthError('invalid_token', 401, 'token is expired');
  return claims;
}
