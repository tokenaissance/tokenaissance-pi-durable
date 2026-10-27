import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

// Isolated environment first: config reads process.env at import time.
const directory = await mkdtemp(join(tmpdir(), 'tokenaissance-vcs-test-'));
Object.assign(process.env, {
  DATABASE_PROVIDER: 'sqlite',
  DATABASE_URL: `file:${directory}/test.db`,
  AUTH_SECRET: 'isolated-vcs-test-secret-not-a-real-credential',
  NODE_ENV: 'test',
  VITE_APP_URL: 'http://localhost:3000',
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

/** The fake IdP: only the RFC 8693 grant is accepted, and it echoes the resource. */
interface IdpCall {
  grantType: string;
  subjectToken: string;
  resource: string;
  audience: string;
}
const idpCalls: IdpCall[] = [];
const idp: Server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  idpCalls.push({
    grantType: form.get('grant_type') ?? '',
    subjectToken: form.get('subject_token') ?? '',
    resource: form.get('resource') ?? '',
    audience: form.get('audience') ?? '',
  });
  const ok =
    form.get('grant_type') ===
    'urn:ietf:params:oauth:grant-type:token-exchange';
  response.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify(
      ok
        ? {
            access_token: `scoped:${form.get('resource')}`,
            token_type: 'Bearer',
            expires_in: 300,
          }
        : { error: 'unsupported_grant_type' }
    )
  );
});

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve((server.address() as { port: number }).port)
    )
  );

const bridgePort = await listen(bridge);
const idpPort = await listen(idp);
Object.assign(process.env, {
  VCS_BRIDGE_URL: `http://127.0.0.1:${bridgePort}`,
  VCS_BRIDGE_TOKEN: 'test-service-token',
  VCS_IDP_TOKEN_ENDPOINT: `http://127.0.0.1:${idpPort}/token`,
  VCS_RESOURCE_TEMPLATE: 'https://vcs.example.com/partitions/{id}',
  VCS_AUDIENCE: 'vcs',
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
    .values([
      permission('p-vcs-read', 'vcs.read'),
      permission('p-vcs-write', 'vcs.write'),
      permission('p-vcs-token', 'vcs.token'),
    ]);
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
      { id: 'rp-1', roleId: 'role-reader', permissionId: 'p-vcs-read' },
      { id: 'rp-2', roleId: 'role-writer', permissionId: 'p-vcs-read' },
      { id: 'rp-3', roleId: 'role-writer', permissionId: 'p-vcs-write' },
      { id: 'rp-4', roleId: 'role-writer', permissionId: 'p-vcs-token' },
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
  idp.close();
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
  assert.deepEqual(names.sort(), [
    'vcs_auth_info',
    'vcs_branch_create',
    'vcs_health',
    'vcs_lock',
    'vcs_projects',
    'vcs_status',
    'vcs_token',
  ]);
});

test('a read tool reaches the bridge with a request id and the actor id', async () => {
  bridgeCalls.length = 0;
  const result = await callMcp(toolCall('vcs_projects', {}), readerKey);
  const payload = toolPayload(result);
  assert.deepEqual(payload.repositories, ['wayfare', 'atlas']);
  const [call] = bridgeCalls;
  assert.equal(call.op, 'repository.list');
  assert.equal(call.authorization, 'Bearer test-service-token');
  assert.equal(call.clientId, readerId);
  assert.ok(call.requestId.length > 0);
  // The request id the Worker answered with is the one the bridge logged.
  assert.equal(result.headers.get('x-request-id'), call.requestId);
});

test('read alone does not allow a write', async () => {
  const result = await callMcp(
    toolCall('vcs_branch_create', { dir: 'wayfare', name: 'feature' }),
    readerKey
  );
  assert.equal(result.json.result.isError, true);
  assert.match(
    result.json.result.content[0].text,
    /missing permission vcs\.write/
  );
});

test('a writer reaches the bridge for a write', async () => {
  bridgeCalls.length = 0;
  await callMcp(
    toolCall('vcs_branch_create', { dir: 'wayfare', name: 'feature' }),
    writerKey
  );
  assert.equal(bridgeCalls[0].op, 'branch.create');
  assert.deepEqual(bridgeCalls[0].args, { dir: 'wayfare', name: 'feature' });
});

test('vcs_token exchanges the caller token for a scoped one', async () => {
  idpCalls.length = 0;
  const result = await callMcp(
    toolCall('vcs_token', { partition: 'wayfare' }),
    writerKey
  );
  const payload = toolPayload(result);
  assert.equal(
    payload.access_token,
    'scoped:https://vcs.example.com/partitions/wayfare'
  );
  assert.equal(payload.expires_in, 300);
  const [call] = idpCalls;
  assert.equal(
    call.grantType,
    'urn:ietf:params:oauth:grant-type:token-exchange'
  );
  assert.equal(call.audience, 'vcs');
  // The subject token is the caller's own key, and it only ever travels in the body.
  assert.equal(call.subjectToken, writerKey);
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

test('the protected-resource metadata names the scopes and the IdP', () => {
  const metadata = protectedResourceMetadata('https://app.example.test');
  assert.equal(metadata.resource, 'https://app.example.test');
  assert.deepEqual(metadata.scopes_supported.sort(), [
    'vcs.read',
    'vcs.token',
    'vcs.write',
  ]);
  assert.deepEqual(metadata.authorization_servers, [
    `http://127.0.0.1:${idpPort}`,
  ]);
});
