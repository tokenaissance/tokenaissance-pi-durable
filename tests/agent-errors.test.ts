// The agent routes' one answer for a conversation the caller may not serve.
//
// This file drives the exported route handlers, not the helper in isolation:
// the auth, quota, billing and audit code in between is real, and only the
// Durable Object is a stub. The stub throws a *plain* `Error` whose `name` is
// `SubagentConversationError`, which is what an error looks like after crossing
// Durable Object RPC — the prototype is gone, the name is not. If any route went
// back to `instanceof`, every assertion here would fail.
//
// The contract under test:
//   unknown id and a subagent's child id  → 404 {code:-1, message:"Conversation
//   not found", data:{reason:"not_found"}} on all six paths, byte for byte;
//   any other failure                    → 500 with a generic body;
//   removed conversation (410) and full workspace (413) reachable by name.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// An isolated SQLite DB: no other test file's rows, and no application module
// loads before the environment is in place.
const directory = await mkdtemp(
  join(tmpdir(), 'tokenaissance-agent-errors-test-')
);
Object.assign(process.env, {
  DATABASE_PROVIDER: 'sqlite',
  DATABASE_URL: `file:${directory}/test.db`,
  AUTH_SECRET: 'isolated-agent-errors-secret-not-a-real-credential',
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

const { db } = await import('../src/core/db');
const schema = await import('../src/config/db/schema');
const { getAuth } = await import('../src/core/auth');
const { hashPassword } = await import('better-auth/crypto');
const { grant } = await import('../src/modules/credits/service');
const { conversationBelongsTo } =
  await import('../src/server/agent/session-gateway');
const { startWatch, isUnknownConversation, sessionErrorResponse } =
  await import('../src/server/agent/session-errors');
const { serveWorkspaceRequest } =
  await import('../src/routes/api/agent/sessions/$id/files');
const { Route: messagesRoute } =
  await import('../src/routes/api/agent/sessions/$id/messages');
const { Route: abortRoute } =
  await import('../src/routes/api/agent/sessions/$id/abort');
const { Route: sessionRoute } =
  await import('../src/routes/api/agent/sessions/$id/index');

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

const userId = 'agent-errors-user';
const sessionId = '77';

await db()
  .insert(schema.user)
  .values({ id: userId, name: 'Errors', email: 'errors@example.test' });
await db()
  .insert(schema.account)
  .values({
    id: `${userId}-password`,
    accountId: userId,
    userId,
    providerId: 'credential',
    password: await hashPassword('agent-errors-password-123'),
  });
const signedIn = await getAuth().api.signInEmail({
  body: { email: 'errors@example.test', password: 'agent-errors-password-123' },
  asResponse: true,
  headers: new Headers({ Origin: 'http://localhost:3000' }),
});
assert.equal(signedIn.status, 200);
const cookie = signedIn.headers
  .getSetCookie()
  .map((value: string) => value.split(';')[0])
  .join('; ');

// Enough for every POST in this file; each failed submit refunds its reservation.
await grant({ userId, credits: 100 });

const messagesGET = (messagesRoute.options as any).server.handlers.GET;
const messagesPOST = (messagesRoute.options as any).server.handlers.POST;
const abortPOST = (abortRoute.options as any).server.handlers.POST;
const sessionDELETE = (sessionRoute.options as any).server.handlers.DELETE;

type Fault = 'child' | 'unknown' | 'generic' | 'archived' | 'workspace-full';

/** What an error looks like on this side of the RPC boundary: name + message. */
function fault(kind: Fault): Error {
  switch (kind) {
    case 'child': {
      const error = new Error(
        `Conversation ${sessionId} belongs to a subagent`
      );
      error.name = 'SubagentConversationError';
      return error;
    }
    case 'unknown':
      return new Error(`Unknown pi session ${sessionId}`);
    case 'archived': {
      const error = new Error(`Conversation ${sessionId} was removed`);
      error.name = 'ArchivedConversationError';
      return error;
    }
    case 'workspace-full': {
      const error = new Error('The workspace is using 1024 MB of its 1024 MB.');
      error.name = 'WorkspaceFullError';
      return error;
    }
    case 'generic':
      return new Error('Durable Object storage reset (internal detail)');
  }
}

interface GatewayCalls {
  removes: number;
  submits: number;
}

/**
 * The only stub: everything else in the route is the real code. Every method
 * that reaches the object throws the configured fault, so the same fixture can
 * drive all six paths.
 */
function stubGateway(kind: Fault): GatewayCalls {
  const calls: GatewayCalls = { removes: 0, submits: 0 };
  (globalThis as { __CF_ENV__?: unknown }).__CF_ENV__ = {
    SESSION: {
      idFromName: (name: string) => name,
      get: () => ({
        claimQuota: async () => ({ allowed: true }),
        messages: async () => {
          throw fault(kind);
        },
        submit: async () => {
          calls.submits += 1;
          throw fault(kind);
        },
        abort: async () => {
          throw fault(kind);
        },
        remove: async () => {
          calls.removes += 1;
          return true;
        },
        watch: async () => {
          throw fault(kind);
        },
      }),
    },
  };
  return calls;
}

let calls = 0;

/** A fresh `x-forwarded-for` per request: the per-route buckets are in-memory. */
function headers(): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie,
    'x-forwarded-for': `203.0.${Math.floor(++calls / 250)}.${calls % 250}`,
  };
}

function request(path: string, method: string, body?: unknown): Request {
  return new Request(`http://localhost:3000/api/agent/sessions/${path}`, {
    method,
    headers: headers(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function messagesGet() {
  return messagesGET({
    request: request(`${sessionId}/messages`, 'GET'),
    params: { id: sessionId },
  });
}

async function messagesPost(operationId: string) {
  return messagesPOST({
    request: request(`${sessionId}/messages`, 'POST', {
      text: 'hello',
      operationId,
    }),
    params: { id: sessionId },
  });
}

async function abortPost() {
  return abortPOST({
    request: request(`${sessionId}/abort`, 'POST', {}),
    params: { id: sessionId },
  });
}

async function sessionDelete() {
  return sessionDELETE({
    request: request(sessionId, 'DELETE'),
    params: { id: sessionId },
  });
}

/** `files` through its exported decision seam, with the real ownership probe. */
async function filesGet() {
  return serveWorkspaceRequest({
    method: 'GET',
    url: new URL(
      `http://localhost:3000/api/agent/sessions/${sessionId}/files?dir=`
    ),
    body: null,
    headers: new Headers(headers()),
    ownsConversation: () => conversationBelongsTo(userId, sessionId),
    // Ownership is decided first; a refused conversation must never get here.
    openSandbox: () => {
      throw new Error('the sandbox was opened for a refused conversation');
    },
  });
}

/** `events` through the helper its route now calls before streaming. */
async function eventsGet() {
  const started = await startWatch(
    {
      watch: async () => {
        throw fault(currentFault);
      },
    },
    userId,
    sessionId
  );
  return started.ok ? new Response(null, { status: 200 }) : started.response;
}

let currentFault: Fault = 'unknown';

const NOT_FOUND = {
  code: -1,
  message: 'Conversation not found',
  data: { reason: 'not_found' },
};

/** Every conversation route, in one call, under the same stub. */
async function everyPath() {
  const responses = [
    await messagesGet(),
    await messagesPost(`op-${currentFault}-${++calls}`),
    await abortPost(),
    await sessionDelete(),
    await filesGet(),
    await eventsGet(),
  ];
  return Promise.all(
    responses.map(async (response) => ({
      status: response.status,
      body: await response.json(),
    }))
  );
}

for (const kind of ['child', 'unknown'] as const) {
  test(`${kind} ids answer the identical 404 body on all six paths`, async () => {
    currentFault = kind;
    const gateway = stubGateway(kind);

    const answers = await everyPath();

    for (const answer of answers) {
      assert.equal(answer.status, 404, `${kind}: status`);
      assert.deepEqual(answer.body, NOT_FOUND, `${kind}: body`);
    }
    // DELETE probes before removing: an id the user does not own never reaches
    // `remove()`, so it cannot be tombstoned into a 200 `{removed:true}`.
    assert.equal(gateway.removes, 0, 'remove() was not called');
    // The submit path billed and then refunded, not skipped billing: the
    // reservation is real, which is why the refund path is exercised here too.
    assert.equal(gateway.submits, 1, 'the submit fault was reached');
  });
}

test('a generic failure is a 500 whose body does not leak the message', async () => {
  currentFault = 'generic';
  stubGateway('generic');

  const answers = await everyPath();

  for (const answer of answers) {
    assert.equal(answer.status, 500, 'status');
    assert.equal(answer.body.code, -1);
    assert.ok(
      !JSON.stringify(answer.body).includes('Durable Object storage reset'),
      'the object error text stayed out of the response'
    );
    assert.ok(
      !JSON.stringify(answer.body).includes('internal detail'),
      'the object error text stayed out of the response'
    );
  }
});

test('a removed conversation still reaches the 410 branch', async () => {
  // A plain Error with the name, not an instance: the class was thrown inside
  // the object, and this is what survives the boundary.
  currentFault = 'archived';
  const gateway = stubGateway('archived');

  const response = await messagesPost('op-archived-1');
  assert.equal(response.status, 410);
  assert.deepEqual(await response.json(), {
    code: -1,
    message: `Conversation ${sessionId} was removed`,
    data: { reason: 'archived' },
  });
  assert.equal(gateway.removes, 0);
});

test('a full workspace still reaches the 413 branch', async () => {
  currentFault = 'workspace-full';
  stubGateway('workspace-full');

  const response = await messagesPost('op-workspace-full-1');
  assert.equal(response.status, 413);
  const body = await response.json();
  assert.equal(body.code, -1);
  assert.equal(body.data.reason, 'workspace_full');
});

// The event stream reaches pi through a different call than `messages()`, and
// pi words an unknown session its own way there. A route-level miss turned a
// bogus id into a 500 while the transcript route answered 404 — caught by e2e.
test('the stream wording for an unknown session is still a 404', async () => {
  for (const message of [
    'Unknown pi session 999999999',
    'Invalid pi session 999999999',
    'Session not found',
    'Conversation not found',
    'Conversation 999999999 does not exist',
  ]) {
    const error = new Error(message);
    assert.equal(isUnknownConversation(error), true, message);
    const response = sessionErrorResponse(error);
    assert.equal(response.status, 404, message);
    const body = await response.json();
    assert.equal(body.code, -1);
    assert.deepEqual(body.data, { reason: 'not_found' });
  }
  const unrelated = new Error('container is not configured');
  assert.equal(isUnknownConversation(unrelated), false);
  assert.equal(sessionErrorResponse(unrelated).status, 500);
});
