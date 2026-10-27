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
// The deployment signs the VCS token itself; the test holds the private half and
// verifies with the public half the VCS would fetch.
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
  if (body.op === 'auth.token') {
    response.end(
      JSON.stringify({
        ok: true,
        data: {
          token: 'identity-token-from-cli',
          token_type: 'Bearer',
          user_id: 'writer@example.test',
          resource: '',
          expires_at: '2026-10-27T01:00:00.000Z',
          auth_url: 'https://vcs.example.test',
        },
      })
    );
    return;
  }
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

let readerKey: string;
let writerKey: string;
let readerId: string;
let writerId: string;

const permission = (id: string, code: string) => ({
  id,
  code,
  resource: code.split('.')[0],
  action: code.split('.')[1],
  title: code,
});

before(async () => {
  await db()
    .insert(schema.permission)
    .values([permission('p-vcs-auth', 'vcs.auth')]);
  await db()
    .insert(schema.role)
    .values([
      {
        id: 'role-reader',
        name: 'vcs-reader',
        title: 'Reader',
        status: 'active',
      },
      {
        id: 'role-writer',
        name: 'vcs-writer',
        title: 'Writer',
        status: 'active',
      },
    ]);
  await db()
    .insert(schema.rolePermission)
    .values([
      // The reader role gets nothing on purpose: health must answer anyway.
      { id: 'rp-4', roleId: 'role-writer', permissionId: 'p-vcs-auth' },
    ]);
  // Agents are `user.type = 'api'` service accounts; their keys are
  // `apikey.type = 'admin'`, which is what authenticateAdmin accepts.
  const reader = await adminAccess.createAgent({
    name: 'vcs reader',
    roleIds: ['role-reader'],
    operatorPermissions: ['*'],
  });
  const writer = await adminAccess.createAgent({
    name: 'vcs writer',
    roleIds: ['role-writer'],
    operatorPermissions: ['*'],
  });
  readerId = reader.id;
  writerId = writer.id;
  readerKey = (
    await adminAccess.createAgentKey({
      agentId: reader.id,
      name: 'reader key',
      expiresAt: null,
    })
  ).token;
  writerKey = (
    await adminAccess.createAgentKey({
      agentId: writer.id,
      name: 'writer key',
      expiresAt: null,
    })
  ).token;
});

after(() => {
  bridge.close();
});

interface McpResult {
  status: number;
  headers: Headers;
  json: any;
}

/** POST one JSON-RPC message and unwrap either a JSON or an SSE body. */
async function callMcp(
  body: unknown,
  key?: string,
  url = 'http://localhost:3000/api/mcp/vcs'
): Promise<McpResult> {
  const response = await handleVcsMcp(
    new Request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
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
});

test('initialize answers as vcs, not as the backend', async () => {
  const result = await callMcp(initialize, readerKey);
  assert.equal(result.status, 200);
  assert.equal(result.json.result.serverInfo.name, 'vcs');
  assert.ok(!JSON.stringify(result.json).includes('lore'));
});

test('tools/list exposes the vcs surface', async () => {
  const result = await callMcp(
    { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
    readerKey
  );
  const names = (result.json.result.tools as { name: string }[]).map(
    (tool) => tool.name
  );
  assert.deepEqual(names.sort(), ['vcs_auth', 'vcs_health']);
});

test('vcs_auth returns a token this deployment signed', async () => {
  bridgeCalls.length = 0;
  const result = await callMcp(toolCall('vcs_auth', {}), writerKey);
  const payload = toolPayload(result);
  assert.equal(payload.token_type, 'Bearer');
  assert.equal(payload.user_id, writerId);
  assert.equal(payload.auth_url, 'http://localhost:3000');
  assert.ok(Date.parse(payload.expires_at) > Date.now());

  // Nothing is exchanged through the bridge any more: no /rpc call happens.
  assert.equal(bridgeCalls.length, 0);

  const [header, claims, signature] = String(payload.token).split('.');
  const decodedHeader = JSON.parse(Buffer.from(header, 'base64url').toString());
  const decodedClaims = JSON.parse(Buffer.from(claims, 'base64url').toString());
  assert.equal(decodedHeader.alg, 'RS256');
  assert.equal(decodedHeader.kid, 'test-vcs');
  assert.equal(decodedClaims.iss, 'http://localhost:3000');
  assert.equal(decodedClaims.aud, 'lore-service');
  assert.equal(decodedClaims.sub, writerId);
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

test('vcs_health reports the bridge and the backend without any permission', async () => {
  // A reader key is enough, and in fact no vcs.* permission is required at all:
  // liveness must answer even for a caller that can do nothing else.
  const result = await callMcp(toolCall('vcs_health', {}), readerKey);
  const payload = toolPayload(result);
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
    const result = await callMcp(toolCall('vcs_health', {}), readerKey);
    const payload = toolPayload(result);
    assert.equal(payload.ok, false);
    assert.equal(payload.bridge.reachable, false);
    assert.equal(payload.worker, 'up');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the metadata names one scope and no authorization server', () => {
  const metadata = protectedResourceMetadata('https://app.example.test');
  assert.equal(metadata.resource, 'https://app.example.test');
  assert.deepEqual(metadata.scopes_supported, ['vcs.auth']);
  // No authorization_servers: the VCS never issues tokens to our clients.
  assert.equal('authorization_servers' in metadata, false);
});
