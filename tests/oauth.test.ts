import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { eq } from 'drizzle-orm';

// Isolated environment first: `@/config` reads process.env at import time and
// the OAuth adapters read the signing key from it, so nothing below may be
// imported before this block.
const directory = await mkdtemp(join(tmpdir(), 'tokenaissance-oauth-test-'));
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_JWK = {
  ...privateKey.export({ format: 'jwk' }),
  kid: 'test-oauth',
  alg: 'RS256',
};
Object.assign(process.env, {
  DATABASE_PROVIDER: 'sqlite',
  DATABASE_URL: `file:${directory}/test.db`,
  AUTH_SECRET: 'isolated-oauth-test-secret-not-a-real-credential',
  NODE_ENV: 'test',
  VITE_APP_URL: 'http://localhost:3000',
  VCS_JWT_PRIVATE_JWK: JSON.stringify(TEST_JWK),
  VCS_JWT_ISSUER: 'http://localhost:3000',
  VCS_JWT_AUDIENCE: 'lore-service',
  VCS_JWT_TTL_SECONDS: '300',
  VCS_JWT_ROOT_DOMAINS: 'lore,vcs.example.test',
  VCS_JWT_ENV: 'development',
});
execFileSync(
  process.execPath,
  [
    'node_modules/drizzle-kit/bin.cjs',
    'push',
    '--dialect=sqlite',
    '--schema=./src/config/db/schema.sqlite.ts',
    `--url=${process.env.DATABASE_URL}`,
    '--force',
  ],
  { stdio: 'pipe', env: process.env }
);

const { db } = await import('../src/core/db');
const schema = await import('../src/config/db/schema');
const { oauthDeps } = await import('../src/server/oauth/deps');
const { createSecrets } = await import('../src/server/oauth/secrets');
const {
  approveDevice,
  authorize,
  clientCredentials,
  denyDevice,
  deviceAuthorization,
  exchangeCode,
  exchangeForLore,
  pollDeviceCode,
  refresh,
  revokeRefresh,
  verifyMcpToken,
} = await import('../src/server/oauth/use-cases');
const { loadDeviceRequest } = await import('../src/server/oauth/device-view');

const deps = oauthDeps();
const secrets = createSecrets();

const USER_ID = 'user-oauth-test';
const SERVICE_ACCOUNT_ID = 'sa-ci-oauth-test';
const REDIRECT_URI = 'http://127.0.0.1:4567/callback';
const CI_SECRET = 'ci-client-secret-for-tests';

const PUBLIC_CLIENT = 'desktop-harness';
const CI_CLIENT = 'ci-runner';
const DEVICE_CLIENT = 'cloud-agent';
const SECOND_DEVICE_CLIENT = 'cloud-agent-two';

/** PKCE pair computed independently of the implementation under test. */
function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function codeFor(scope: string, clientId = PUBLIC_CLIENT) {
  const { verifier, challenge } = pkce();
  const grant = await authorize(deps, {
    clientId,
    redirectUri: REDIRECT_URI,
    scope,
    state: 'state-123',
    codeChallenge: challenge,
    userId: USER_ID,
  });
  return { grant, verifier, challenge };
}

async function tokensFor(scope: string) {
  const { grant, verifier } = await codeFor(scope);
  return exchangeCode(deps, {
    code: grant.code,
    clientId: PUBLIC_CLIENT,
    redirectUri: REDIRECT_URI,
    codeVerifier: verifier,
  });
}

before(async () => {
  await db()
    .insert(schema.oauthClient)
    .values([
      {
        id: 'oc-public',
        clientId: PUBLIC_CLIENT,
        name: 'Desktop harness',
        redirectUris: JSON.stringify([REDIRECT_URI]),
        grantTypes: JSON.stringify(['authorization_code', 'refresh_token']),
        scopes: JSON.stringify(['lore:read', 'lore:write']),
        public: true,
        clientSecretHash: null,
        serviceAccountId: null,
      },
      {
        id: 'oc-ci',
        clientId: CI_CLIENT,
        name: 'CI runner',
        redirectUris: JSON.stringify([]),
        grantTypes: JSON.stringify(['client_credentials']),
        scopes: JSON.stringify(['lore:read', 'lore:write']),
        public: false,
        clientSecretHash: await secrets.sha256(CI_SECRET),
        serviceAccountId: SERVICE_ACCOUNT_ID,
      },
      {
        id: 'oc-device',
        clientId: DEVICE_CLIENT,
        name: 'Cloud agent',
        redirectUris: JSON.stringify([]),
        grantTypes: JSON.stringify([
          'urn:ietf:params:oauth:grant-type:device_code',
        ]),
        scopes: JSON.stringify(['lore:read', 'lore:write']),
        public: true,
        clientSecretHash: null,
        serviceAccountId: null,
      },
      {
        id: 'oc-device-two',
        clientId: SECOND_DEVICE_CLIENT,
        name: 'Cloud agent two',
        redirectUris: JSON.stringify([]),
        grantTypes: JSON.stringify([
          'urn:ietf:params:oauth:grant-type:device_code',
        ]),
        scopes: JSON.stringify(['lore:read', 'lore:write']),
        public: true,
        clientSecretHash: null,
        serviceAccountId: null,
      },
    ]);
});

test('authorization code + PKCE S256 issues an aud=mcp token', async () => {
  const { grant, verifier } = await codeFor('lore:read lore:write');
  assert.equal(grant.redirectUri, REDIRECT_URI);
  assert.equal(grant.state, 'state-123');

  const tokens = await exchangeCode(deps, {
    code: grant.code,
    clientId: PUBLIC_CLIENT,
    redirectUri: REDIRECT_URI,
    codeVerifier: verifier,
  });

  assert.equal(tokens.token_type, 'Bearer');
  assert.ok(tokens.expires_in > 0 && tokens.expires_in <= 300);
  assert.ok(tokens.refresh_token);
  assert.equal(tokens.scope, 'lore:read lore:write');

  const claims = await verifyMcpToken(deps, tokens.access_token);
  assert.equal(claims.aud, 'mcp');
  assert.equal(claims.sub, USER_ID);
  assert.equal(claims.azp, PUBLIC_CLIENT);
  assert.equal(claims.scope, 'lore:read lore:write');
  assert.equal(claims.env, 'development');
  assert.equal(claims.iss, 'http://localhost:3000');
  assert.ok(claims.exp > claims.iat);
  // The signature is a real RS256 signature over the claims.
  assert.ok(await deps.signer.verify(tokens.access_token));
  assert.equal(await deps.signer.verify(`${tokens.access_token}x`), null);
});

test('authorize enforces the redirect URI and the scope subset', async () => {
  const { challenge } = pkce();
  await assert.rejects(
    authorize(deps, {
      clientId: PUBLIC_CLIENT,
      redirectUri: 'http://127.0.0.1:4567/not-registered',
      scope: 'lore:read',
      codeChallenge: challenge,
      userId: USER_ID,
    }),
    { name: 'OAuthError', code: 'invalid_request' }
  );
  await assert.rejects(
    authorize(deps, {
      clientId: PUBLIC_CLIENT,
      redirectUri: REDIRECT_URI,
      scope: 'lore:read admin:write',
      codeChallenge: challenge,
      userId: USER_ID,
    }),
    { name: 'OAuthError', code: 'invalid_scope' }
  );
});

test('a wrong verifier fails and a used code cannot be replayed', async () => {
  const first = await codeFor('lore:read');
  await assert.rejects(
    exchangeCode(deps, {
      code: first.grant.code,
      clientId: PUBLIC_CLIENT,
      redirectUri: REDIRECT_URI,
      codeVerifier: pkce().verifier,
    }),
    { name: 'OAuthError', code: 'invalid_grant' }
  );

  const second = await codeFor('lore:read');
  await exchangeCode(deps, {
    code: second.grant.code,
    clientId: PUBLIC_CLIENT,
    redirectUri: REDIRECT_URI,
    codeVerifier: second.verifier,
  });
  await assert.rejects(
    exchangeCode(deps, {
      code: second.grant.code,
      clientId: PUBLIC_CLIENT,
      redirectUri: REDIRECT_URI,
      codeVerifier: second.verifier,
    }),
    { name: 'OAuthError', code: 'invalid_grant' }
  );
});

test('a code must be exchanged with the exact redirect URI and its own client', async () => {
  const { grant, verifier } = await codeFor('lore:read');
  await assert.rejects(
    exchangeCode(deps, {
      code: grant.code,
      clientId: PUBLIC_CLIENT,
      redirectUri: 'http://127.0.0.1:4567/other',
      codeVerifier: verifier,
    }),
    { name: 'OAuthError', code: 'invalid_grant' }
  );
});

test('refresh rotation revokes the old token and stores the real env', async () => {
  const tokens = await tokensFor('lore:write');
  const first = tokens.refresh_token;
  assert.ok(first);

  const rotated = await refresh(deps, {
    refreshToken: first,
    clientId: PUBLIC_CLIENT,
  });
  assert.ok(rotated.refresh_token);
  assert.notEqual(rotated.refresh_token, first);
  assert.equal(rotated.scope, 'lore:write');

  await assert.rejects(
    refresh(deps, { refreshToken: first, clientId: PUBLIC_CLIENT }),
    { name: 'OAuthError', code: 'invalid_grant' }
  );

  // A lost-response retry inside the grace window must not kill the rotated
  // token; outside it, replay is treated as theft (covered below).
  const again = await refresh(deps, {
    refreshToken: rotated.refresh_token!,
    clientId: PUBLIC_CLIENT,
  });
  assert.ok(again.access_token);

  const [stored] = await db()
    .select()
    .from(schema.oauthRefreshToken)
    .where(
      eq(schema.oauthRefreshToken.refreshHash, await secrets.sha256(first))
    );
  assert.equal(stored.env, 'development');
  assert.ok(stored.revokedAt);
});

test('client credentials issues a service-account token only for confidential clients', async () => {
  const tokens = await clientCredentials(deps, {
    clientId: CI_CLIENT,
    clientSecret: CI_SECRET,
    scope: 'lore:write',
  });
  assert.equal(tokens.refresh_token, undefined);
  assert.equal(tokens.scope, 'lore:write');
  const claims = await verifyMcpToken(deps, tokens.access_token);
  assert.equal(claims.sub, SERVICE_ACCOUNT_ID);
  assert.equal(claims.azp, CI_CLIENT);
  assert.equal(claims.aud, 'mcp');

  await assert.rejects(
    clientCredentials(deps, {
      clientId: PUBLIC_CLIENT,
      clientSecret: 'anything',
      scope: 'lore:read',
    }),
    { name: 'OAuthError', code: 'unauthorized_client' }
  );
  await assert.rejects(
    clientCredentials(deps, {
      clientId: CI_CLIENT,
      clientSecret: 'wrong-secret',
      scope: 'lore:read',
    }),
    { name: 'OAuthError', code: 'invalid_client' }
  );
});

test('device flow: pending, approve, tokens, then consumed', async () => {
  const start = await deviceAuthorization(deps, {
    clientId: DEVICE_CLIENT,
    scope: 'lore:read lore:write',
  });
  assert.match(start.user_code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(start.interval, 5);
  assert.ok(start.expires_in > 0);
  assert.ok(start.verification_uri.endsWith('/oauth/device'));
  assert.ok(start.verification_uri_complete.includes(start.user_code));

  await assert.rejects(
    pollDeviceCode(deps, {
      deviceCode: start.device_code,
      clientId: DEVICE_CLIENT,
    }),
    { name: 'OAuthError', code: 'authorization_pending' }
  );
  // RFC 8628: a second poll inside the advertised interval is throttled.
  await assert.rejects(
    pollDeviceCode(deps, {
      deviceCode: start.device_code,
      clientId: DEVICE_CLIENT,
    }),
    { name: 'OAuthError', code: 'slow_down' }
  );
  // A different client cannot claim this device code.
  await assert.rejects(
    pollDeviceCode(deps, {
      deviceCode: start.device_code,
      clientId: SECOND_DEVICE_CLIENT,
    }),
    { name: 'OAuthError', code: 'invalid_grant' }
  );

  await approveDevice(deps, { userCode: start.user_code, userId: USER_ID });
  const tokens = await pollDeviceCode(deps, {
    deviceCode: start.device_code,
    clientId: DEVICE_CLIENT,
  });
  assert.ok(tokens.refresh_token);
  const claims = await verifyMcpToken(deps, tokens.access_token);
  assert.equal(claims.sub, USER_ID);
  assert.equal(claims.azp, DEVICE_CLIENT);
  assert.equal(claims.scope, 'lore:read lore:write');

  await assert.rejects(
    pollDeviceCode(deps, {
      deviceCode: start.device_code,
      clientId: DEVICE_CLIENT,
    }),
    { name: 'OAuthError', code: 'invalid_grant' }
  );
});

test('device view is a pure, session-free lookup', async () => {
  const start = await deviceAuthorization(deps, { clientId: DEVICE_CLIENT });
  const view = await loadDeviceRequest(deps, start.user_code);
  assert.deepEqual(view, {
    status: 'pending',
    userCode: start.user_code,
    clientName: 'Cloud agent',
    scopes: ['lore:read', 'lore:write'],
  });
  assert.equal((await loadDeviceRequest(deps, 'NOPE')).status, 'invalid');
});

test('device polls use an atomic slot and increase the backoff', async () => {
  const start = await deviceAuthorization(deps, { clientId: DEVICE_CLIENT });
  const results = await Promise.allSettled([
    pollDeviceCode(deps, {
      deviceCode: start.device_code,
      clientId: DEVICE_CLIENT,
    }),
    pollDeviceCode(deps, {
      deviceCode: start.device_code,
      clientId: DEVICE_CLIENT,
    }),
  ]);
  const codes = results.map((result) =>
    result.status === 'rejected' ? result.reason.code : 'token'
  );
  assert.deepEqual(codes.sort(), ['authorization_pending', 'slow_down']);

  const record = await deps.repos.devices.findByDeviceCode(
    await secrets.sha256(start.device_code)
  );
  assert.equal(record?.pollInterval, 10);
});

test('device flow: denied and expired codes are terminal errors', async () => {
  const denied = await deviceAuthorization(deps, { clientId: DEVICE_CLIENT });
  await denyDevice(deps, denied.user_code);
  await assert.rejects(
    pollDeviceCode(deps, {
      deviceCode: denied.device_code,
      clientId: DEVICE_CLIENT,
    }),
    { name: 'OAuthError', code: 'access_denied' }
  );

  const expiredCode = 'expired-device-code-for-tests';
  await db()
    .insert(schema.oauthDeviceCode)
    .values({
      id: 'dc-expired',
      deviceCodeHash: await secrets.sha256(expiredCode),
      userCode: 'ZZZZZZZZ',
      clientId: DEVICE_CLIENT,
      userId: null,
      scope: 'lore:read',
      audience: 'mcp',
      status: 'pending',
      expiresAt: new Date(Date.now() - 60_000),
    });
  await assert.rejects(
    pollDeviceCode(deps, { deviceCode: expiredCode, clientId: DEVICE_CLIENT }),
    { name: 'OAuthError', code: 'expired_token' }
  );

  await assert.rejects(denyDevice(deps, 'NOSUCHCODE'), {
    name: 'OAuthError',
    code: 'invalid_grant',
  });
});

test('exchangeForLore signs an aud=lore-service JWT with derived claims', async () => {
  const tokens = await tokensFor('lore:read lore:write');
  const lore = await exchangeForLore(deps, {
    accessToken: tokens.access_token,
    requiredScope: 'lore:write',
  });
  assert.equal(lore.token_type, 'Bearer');
  assert.equal(lore.user_id, USER_ID);
  assert.equal(lore.auth_url, 'http://localhost:3000');
  assert.equal(lore.scope, 'lore:read lore:write');

  const claims = await deps.signer.verify(lore.token);
  assert.ok(claims);
  assert.equal(claims.aud, 'lore-service');
  assert.equal(claims.sub, USER_ID);
  assert.equal(claims.azp, PUBLIC_CLIENT);
  assert.deepEqual(claims.act, { sub: PUBLIC_CLIENT });
  assert.equal(claims.env, 'development');
  assert.deepEqual([...claims.permissions!].sort(), ['read', 'write']);
  assert.deepEqual(claims.root_domains, ['lore', 'vcs.example.test']);
  assert.ok(claims.exp - claims.iat > 0 && claims.exp - claims.iat <= 300);

  const readOnly = await tokensFor('lore:read');
  const readLore = await exchangeForLore(deps, {
    accessToken: readOnly.access_token,
    requiredScope: 'lore:read',
  });
  const readClaims = await deps.signer.verify(readLore.token);
  assert.ok(readClaims);
  assert.deepEqual(readClaims.permissions, ['read']);

  const downscoped = await exchangeForLore(deps, {
    accessToken: tokens.access_token,
    scope: 'lore:read',
  });
  assert.equal(downscoped.scope, 'lore:read');
  const downClaims = await deps.signer.verify(downscoped.token);
  assert.ok(downClaims);
  assert.deepEqual(downClaims.permissions, ['read']);

  await assert.rejects(
    exchangeForLore(deps, {
      accessToken: tokens.access_token,
      scope: 'lore:admin',
    }),
    { name: 'OAuthError', code: 'invalid_scope' }
  );

  await assert.rejects(
    exchangeForLore(deps, {
      accessToken: tokens.access_token,
      clientId: SECOND_DEVICE_CLIENT,
    }),
    { name: 'OAuthError', code: 'invalid_client' }
  );

  await assert.rejects(
    exchangeForLore(deps, { accessToken: readOnly.access_token }),
    { name: 'OAuthError', code: 'insufficient_scope' }
  );
  // A lore JWT is not an aud=mcp token, so it cannot be exchanged again.
  await assert.rejects(exchangeForLore(deps, { accessToken: lore.token }), {
    name: 'OAuthError',
    code: 'invalid_token',
  });
});

test('revokeRefresh invalidates a refresh token', async () => {
  const tokens = await tokensFor('lore:read');
  assert.ok(tokens.refresh_token);
  await revokeRefresh(deps, tokens.refresh_token!);
  await assert.rejects(
    refresh(deps, {
      refreshToken: tokens.refresh_token!,
      clientId: PUBLIC_CLIENT,
    }),
    { name: 'OAuthError', code: 'invalid_grant' }
  );
});

test('refresh replay revokes the whole token family', async () => {
  const first = await tokensFor('lore:read');
  const second = await refresh(deps, {
    refreshToken: first.refresh_token!,
    clientId: PUBLIC_CLIENT,
  });
  // Age the old row beyond the grace window, then replay.
  await db()
    .update(schema.oauthRefreshToken)
    .set({ revokedAt: new Date(Date.now() - 60_000) })
    .where(
      eq(
        schema.oauthRefreshToken.refreshHash,
        await secrets.sha256(first.refresh_token!)
      )
    );
  await assert.rejects(
    refresh(deps, {
      refreshToken: first.refresh_token!,
      clientId: PUBLIC_CLIENT,
    }),
    { name: 'OAuthError', code: 'invalid_grant' }
  );
  // The replayed token family is contained: the rotated token is dead too.
  await assert.rejects(
    refresh(deps, {
      refreshToken: second.refresh_token!,
      clientId: PUBLIC_CLIENT,
    }),
    { name: 'OAuthError', code: 'invalid_grant' }
  );
});

test('verifyMcpToken rejects garbage and lore-audience tokens', async () => {
  await assert.rejects(verifyMcpToken(deps, 'not-a-jwt'), {
    name: 'OAuthError',
    code: 'invalid_token',
  });
  const tokens = await tokensFor('lore:read');
  const lore = await exchangeForLore(deps, {
    accessToken: tokens.access_token,
    requiredScope: 'lore:read',
  });
  await assert.rejects(verifyMcpToken(deps, lore.token), {
    name: 'OAuthError',
    code: 'invalid_token',
  });
});
