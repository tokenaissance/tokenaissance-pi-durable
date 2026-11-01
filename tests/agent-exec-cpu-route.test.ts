// The deployment's default `exec` CPU budget reaches the object.
//
// tests/agent-exec.test.ts proves the resolver; this drives the real route so a
// resolver that is right but never called — or a `submit` that drops the value —
// fails here. Auth, quota, billing and audit are the real code; only the
// Durable Object is a stub. The budget comes from a real row in the config
// table, read through the real config service.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// An isolated SQLite DB: no other test file's rows, and no application module
// loads before the environment is in place.
const directory = await mkdtemp(
  join(tmpdir(), 'tokenaissance-agent-exec-cpu-test-')
);
Object.assign(process.env, {
  DATABASE_PROVIDER: 'sqlite',
  DATABASE_URL: `file:${directory}/test.db`,
  AUTH_SECRET: 'isolated-agent-exec-cpu-secret-not-a-real-credential',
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
const { Route } = await import('../src/routes/api/agent/sessions/$id/messages');

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

const userId = 'agent-exec-cpu-user';
const email = 'agent-exec-cpu@example.test';
const password = 'agent-exec-cpu-password-123';
const sessionId = '91';

await db().insert(schema.user).values({ id: userId, name: 'Exec CPU', email });
await db()
  .insert(schema.account)
  .values({
    id: `${userId}-password`,
    accountId: userId,
    userId,
    providerId: 'credential',
    password: await hashPassword(password),
  });
const signedIn = await getAuth().api.signInEmail({
  body: { email, password },
  asResponse: true,
  headers: new Headers({ Origin: 'http://localhost:3000' }),
});
assert.equal(signedIn.status, 200);
const cookie = signedIn.headers
  .getSetCookie()
  .map((value: string) => value.split(';')[0])
  .join('; ');

// The prompt's reservation, plus the operator's default for the tool.
await grant({ userId, credits: 10 });
await db()
  .insert(schema.config)
  .values({ name: 'agent_exec_cpu_ms', value: '6500' });

/** What the route handed `submit`; the stub only records and accepts. */
const submitted: Array<Record<string, unknown>> = [];
(globalThis as { __CF_ENV__?: unknown }).__CF_ENV__ = {
  SESSION: {
    idFromName: (name: string) => name,
    get: () => ({
      claimQuota: async () => ({ allowed: true }),
      submit: async (input: Record<string, unknown>) => {
        submitted.push(input);
        return { accepted: true, operationId: String(input.operationId) };
      },
    }),
  },
};

const messagesPOST = (Route.options as any).server.handlers.POST;

test('the resolved deployment default reaches submit as cpuMs', async () => {
  const response = await messagesPOST({
    request: new Request(
      `http://localhost:3000/api/agent/sessions/${sessionId}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie,
          'x-forwarded-for': '203.0.113.7',
        },
        body: JSON.stringify({
          text: 'hello',
          operationId: 'op-exec-cpu-1',
        }),
      }
    ),
    params: { id: sessionId },
  });

  assert.equal(response.status, 202);
  assert.equal(submitted.length, 1);
  // 6500 is the row above: not the built-in 2000, and not a value the model sent.
  assert.equal(submitted[0].cpuMs, 6_500);
  // The gate itself is still off in this deployment.
  assert.equal(submitted[0].exec, false);
});
