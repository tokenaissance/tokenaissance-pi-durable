import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

// Isolated environment first: config reads process.env at import time.
const directory = await mkdtemp(join(tmpdir(), 'tokenaissance-vcs-test-'));
// The deployment signs both the user access token and the lore token itself;
// the test holds the private half and verifies with the public half the VCS
// would fetch from the JWKS.
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_JWK = {
  ...privateKey.export({ format: 'jwk' }),
  kid: 'test-vcs',
  alg: 'RS256',
};
Object.assign(process.env, {
  DATABASE_PROVIDER: 'sqlite',
  DATABASE_URL: `file:${directory}/test.db`,
  AUTH_SECRET: 'isolated-vcs-test-secret-not-a-real-credential',
  NODE_ENV: 'test',
  VITE_APP_URL: 'http://localhost:3000',
  VCS_JWT_PRIVATE_JWK: JSON.stringify(TEST_JWK),
  VCS_JWT_ISSUER: 'http://localhost:3000',
  VCS_JWT_AUDIENCE: 'lore-service',
  VCS_JWT_TTL_SECONDS: '300',
  VCS_JWT_ROOT_DOMAINS: '.example.test',
  VCS_JWT_ENV: 'development',
  VCS_JWT_EXTRA_JWKS: JSON.stringify([
    { kty: 'RSA', n: 'extra-n', e: 'AQAB', kid: 'vcs-2' },
    { kty: 'RSA', n: 'private', e: 'AQAB', d: 'secret' },
  ]),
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

/** The fake bridge: records what the Worker sent it, answers like the real one. */
interface BridgeCall {
  op: string;
  args: Record<string, unknown>;
  requestId: string;
  clientId: string;
  authorization: string;
}
const bridgeCalls: BridgeCall[] = [];
const bridge: Server = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        ok: true,
        configured: true,
        backend: { state: 'up', latency_ms: 3, checked_at: 'now' },
      })
    );
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  bridgeCalls.push({
    op: body.op,
    args: body.args ?? {},
    requestId: String(request.headers['x-request-id'] ?? ''),
    clientId: String(request.headers['x-client-id'] ?? ''),
    authorization: String(request.headers.authorization ?? ''),
  });
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({
      ok: true,
      data: { echoed: body.op, repositories: ['wayfare', 'atlas'] },
    })
  );
});

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve((server.address() as { port: number }).port)
    )
  );

const bridgePort = await listen(bridge);
Object.assign(process.env, {
  VCS_BRIDGE_URL: `http://127.0.0.1:${bridgePort}`,
  VCS_BRIDGE_TOKEN: 'test-service-token',
});

const { db } = await import('../src/core/db');
const schema = await import('../src/config/db/schema');
const adminAccess = await import('../src/modules/admin-access/service');
const { handleVcsMcp } = await import('../src/server/vcs/mcp');
const { protectedResourceMetadata } = await import('../src/server/vcs/policy');
const { oauthSigner } = await import('../src/server/oauth/signing');
const { oauthDeps } = await import('../src/server/oauth/deps');
const { authorize, exchangeCode } =
  await import('../src/server/oauth/use-cases');

const USER_ID = 'user-lore-writer';
const CLIENT_ID = 'vcs-test-client';
const REDIRECT_URI = 'http://127.0.0.1:7777/callback';

let agentKey: string;

before(async () => {
  // The OAuth subject: a real user, not an agent service account.
  await db().insert(schema.user).values({
    id: USER_ID,
    name: 'Lore Writer',
    email: 'lore-writer@example.test',
    emailVerified: true,
  });
  // The public PKCE client the authorization-code flow uses.
  await db()
    .insert(schema.oauthClient)
    .values({
      id: 'oauth-client-1',
      clientId: CLIENT_ID,
      name: 'VCS test client',
      redirectUris: JSON.stringify([REDIRECT_URI]),
      grantTypes: JSON.stringify(['authorization_code']),
      scopes: JSON.stringify(['lore:read', 'lore:write']),
      public: true,
      clientSecretHash: null,
      serviceAccountId: null,
      createdBy: USER_ID,
    });

  // An admin agent key still exists for the admin plane; it must not
  // authenticate the user MCP any more.
  const agent = await adminAccess.createAgent({
    name: 'vcs admin automation',
    roleIds: [],
    operatorPermissions: ['*'],
  });
  agentKey = (
    await adminAccess.createAgentKey({
      agentId: agent.id,
      name: 'admin key',
      expiresAt: null,
    })
  ).token;
});

after(() => {
  bridge.close();
});

/** Mint a user access token (`aud=mcp`) the way the AS would. */
async function mintAccess(
  scope: string,
  sub = USER_ID,
  aud: 'mcp' | 'lore-service' = 'mcp'
): Promise<string> {
  return (await oauthSigner.signAccess({ sub, azp: CLIENT_ID, scope, aud }))
    .token;
}

interface McpResult {
  status: number;
  headers: Headers;
  json: any;
}

/** POST one JSON-RPC message and unwrap either a JSON or an SSE body. */
async function callMcp(
  body: unknown,
  token?: string,
  init: { url?: string; headers?: Record<string, string> } = {}
): Promise<McpResult> {
  const response = await handleVcsMcp(
    new Request(init.url ?? 'http://localhost:3000/api/mcp/vcs', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
      body: JSON.stringify(body),
    })
  );
  const text = await response.text();
  const payload = text.startsWith('event:')
    ? JSON.parse(
        text
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .join('')
      )
    : text
      ? JSON.parse(text)
      : null;
  return { status: response.status, headers: response.headers, json: payload };
}

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'vcs-test', version: '0' },
  },
};

const toolCall = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name, arguments: args },
});

/** MCP tool results carry the payload as JSON inside a text content block. */
function toolPayload(result: McpResult): any {
  const text = result.json?.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

test('anonymous calls are refused with a discovery challenge', async () => {
  const result = await callMcp(initialize);
  assert.equal(result.status, 401);
  assert.match(
    result.headers.get('www-authenticate') ?? '',
    /resource_metadata="http:\/\/localhost:3000\/\.well-known\/oauth-protected-resource"/
  );
  assert.equal(result.headers.get('cache-control'), 'no-store');
});

test('a malformed bearer token is refused with the same challenge', async () => {
  const result = await callMcp(initialize, 'not-a-jwt');
  assert.equal(result.status, 401);
  assert.match(
    result.headers.get('www-authenticate') ?? '',
    /resource_metadata="/
  );
});

test('an admin agent key no longer authenticates the user MCP', async () => {
  assert.match(agentKey, /^sa_admin_/);
  const result = await callMcp(initialize, agentKey);
  assert.equal(result.status, 401);
});

test('a cross-origin request is refused', async () => {
  const result = await callMcp(initialize, await mintAccess('lore:read'), {
    headers: { origin: 'http://evil.example.test' },
  });
  assert.equal(result.status, 403);
  assert.equal(result.json.error, 'Origin not allowed');
});

test('initialize answers as vcs, not as the backend', async () => {
  const result = await callMcp(initialize, await mintAccess('lore:read'));
  assert.equal(result.status, 200);
  assert.equal(result.json.result.serverInfo.name, 'vcs');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.ok(result.headers.get('x-request-id'));
  assert.ok(!JSON.stringify(result.json).includes('lore'));
});

test('tools/list exposes the vcs surface', async () => {
  const result = await callMcp(
    { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
    await mintAccess('lore:read')
  );
  const names = (result.json.result.tools as { name: string }[]).map(
    (tool) => tool.name
  );
  assert.deepEqual(names.sort(), ['vcs_auth', 'vcs_health']);
});

test('vcs_auth exchanges an authorization-code token for a lore JWT', async () => {
  // Walk the real AS flow: PKCE authorize → code → token. The result is an
  // `aud=mcp` access token, exactly what a client sends to this endpoint.
  const deps = oauthDeps();
  const codeVerifier = 'v'.repeat(64);
  const codeChallenge = await deps.secrets.sha256(codeVerifier);
  const { code } = await authorize(deps, {
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    scope: 'lore:write',
    codeChallenge,
    userId: USER_ID,
  });
  const { access_token: accessToken } = await exchangeCode(deps, {
    code,
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    codeVerifier,
  });
  assert.ok(accessToken);

  bridgeCalls.length = 0;
  const result = await callMcp(toolCall('vcs_auth', {}), accessToken);
  assert.equal(result.status, 200);
  const payload = toolPayload(result);
  assert.equal(payload.token_type, 'Bearer');
  assert.equal(payload.user_id, USER_ID);
  assert.equal(payload.auth_url, 'http://localhost:3000');
  assert.ok(Date.parse(payload.expires_at) > Date.now());

  // No credential is exchanged through the bridge: the Worker signs locally.
  assert.equal(bridgeCalls.length, 0);

  const [header, claims, signature] = String(payload.token).split('.');
  const decodedHeader = JSON.parse(Buffer.from(header, 'base64url').toString());
  const decodedClaims = JSON.parse(Buffer.from(claims, 'base64url').toString());
  assert.equal(decodedHeader.alg, 'RS256');
  assert.equal(decodedHeader.kid, 'test-vcs');
  assert.equal(decodedClaims.iss, 'http://localhost:3000');
  assert.equal(decodedClaims.aud, 'lore-service');
  assert.equal(decodedClaims.sub, USER_ID);
  assert.equal(decodedClaims.azp, CLIENT_ID);
  assert.equal(decodedClaims.scope, 'lore:write');
  assert.deepEqual(decodedClaims.permissions, ['read', 'write']);
  assert.equal(decodedClaims.env, 'development');
  assert.deepEqual(decodedClaims.root_domains, ['example.test']);
  assert.ok(decodedClaims.exp > decodedClaims.iat);

  // The VCS verifies with the public key from the JWKS, and it must pass.
  const { vcsJwks } = await import('../src/server/vcs/auth');
  const [publicJwk] = vcsJwks().keys;
  const key = await crypto.subtle.importKey(
    'jwk',
    publicJwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const valid = await crypto.subtle.verify(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    Buffer.from(signature, 'base64url'),
    new TextEncoder().encode(`${header}.${claims}`)
  );
  assert.equal(valid, true);
});

test('vcs_auth accepts the legacy vcs.auth scope', async () => {
  const result = await callMcp(
    toolCall('vcs_auth', {}),
    await mintAccess('vcs.auth')
  );
  assert.equal(result.status, 200);
  const payload = toolPayload(result);
  assert.equal(payload.user_id, USER_ID);
  const claims = JSON.parse(
    Buffer.from(String(payload.token).split('.')[1], 'base64url').toString()
  );
  assert.equal(claims.aud, 'lore-service');
  assert.deepEqual(claims.permissions, ['read', 'write']);
});

test('vcs_auth refuses a token without the write scope', async () => {
  const result = await callMcp(
    toolCall('vcs_auth', {}),
    await mintAccess('lore:read')
  );
  assert.equal(result.status, 403);
  assert.equal(result.json.code, 'insufficient_scope');
  assert.match(
    result.headers.get('www-authenticate') ?? '',
    /error="insufficient_scope", scope="lore:write"/
  );
});

test('vcs_auth refuses a token minted for another audience', async () => {
  const result = await callMcp(
    toolCall('vcs_auth', {}),
    await mintAccess('lore:write', USER_ID, 'lore-service')
  );
  assert.equal(result.status, 401);
  assert.match(
    result.headers.get('www-authenticate') ?? '',
    /resource_metadata/
  );
});

test('vcs_health answers with a valid token and no scope at all', async () => {
  const result = await callMcp(
    toolCall('vcs_health', {}),
    await mintAccess('')
  );
  assert.equal(result.status, 200);
  const payload = toolPayload(result);
  assert.equal(result.json.result.isError, undefined);
  assert.equal(payload.ok, true);
  assert.equal(payload.worker, 'up');
  assert.equal(payload.bridge.reachable, true);
  assert.equal(payload.bridge.backend, 'up');
  assert.ok(
    typeof payload.request_id === 'string' && payload.request_id.length > 0
  );
});

test('vcs_health reports an unreachable bridge instead of throwing', async () => {
  // config snapshots env at import time, so point fetch itself at a dead end:
  // the point is that a refused connection is reported, not raised.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  try {
    const result = await callMcp(
      toolCall('vcs_health', {}),
      await mintAccess('')
    );
    const payload = toolPayload(result);
    assert.equal(payload.ok, false);
    assert.equal(payload.bridge.reachable, false);
    assert.equal(payload.worker, 'up');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the JWKS publishes the public half only', async () => {
  const { vcsJwks } = await import('../src/server/vcs/auth');
  const jwks = vcsJwks();
  assert.equal(jwks.keys.length, 2);
  const [key] = jwks.keys as Record<string, unknown>[];
  assert.equal(key.kty, 'RSA');
  assert.equal(key.alg, 'RS256');
  assert.equal(key.kid, 'test-vcs');
  assert.equal(key.d, undefined);
  assert.equal(key.p, undefined);
  // The other deployment's public key is published; its private half is not.
  assert.equal(jwks.keys[1].kid, 'vcs-2');
  assert.equal(jwks.keys[1].d, undefined);
});

test('discovery names the issuer and the JWKS', async () => {
  const { vcsDiscovery } = await import('../src/server/vcs/auth');
  const document = vcsDiscovery('http://localhost:3000');
  assert.equal(document.issuer, 'http://localhost:3000');
  assert.equal(
    document.jwks_uri,
    'http://localhost:3000/.well-known/jwks.json'
  );
});

test('the metadata names the lore scopes and this issuer as the AS', () => {
  const metadata = protectedResourceMetadata('https://app.example.test');
  assert.equal(metadata.resource, 'https://app.example.test');
  assert.deepEqual(metadata.scopes_supported, ['lore:read', 'lore:write']);
  assert.deepEqual(metadata.authorization_servers, [
    'https://app.example.test',
  ]);
  assert.deepEqual(metadata.bearer_methods_supported, ['header']);
});
