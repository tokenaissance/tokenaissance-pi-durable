// The abort route: the one agent write whose only trace is now the audit event.
//
// The transcript says a run ended but never who ended it, so the test asserts the
// real route handler writes `agent_run_aborted` — through the real auth, quota and
// recording code, with only the Durable Object replaced by a stub. What it does
// not cover: the Durable Object actually stopping the work (that is pi's), and the
// admin timeline rendering the row (tests/user-timeline.test.ts).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { and, eq } from 'drizzle-orm';

// Isolated SQLite DB; no application modules load before the env is set.
const directory = await mkdtemp(
  join(tmpdir(), 'tokenaissance-abort-audit-test-')
);
Object.assign(process.env, {
  DATABASE_PROVIDER: 'sqlite',
  DATABASE_URL: `file:${directory}/test.db`,
  AUTH_SECRET: 'isolated-abort-audit-secret-not-a-real-credential',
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
const { Route: abortRoute } =
  await import('../src/routes/api/agent/sessions/$id/abort');

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

const ABORT_KIND = 'agent_run_aborted';

await db()
  .insert(schema.user)
  .values({ id: 'u1', name: 'U', email: 'u1@example.test' });
await db()
  .insert(schema.account)
  .values({
    id: 'u1-password',
    accountId: 'u1',
    userId: 'u1',
    providerId: 'credential',
    password: await hashPassword('abort-audit-password-123'),
  });
const signedIn = await getAuth().api.signInEmail({
  body: { email: 'u1@example.test', password: 'abort-audit-password-123' },
  asResponse: true,
  headers: new Headers({ Origin: 'http://localhost:3000' }),
});
assert.equal(signedIn.status, 200);
const cookie = signedIn.headers
  .getSetCookie()
  .map((value: string) => value.split(';')[0])
  .join('; ');

const POST = (abortRoute.options as any).server.handlers.POST;

/**
 * The session object is the only thing stubbed: the route's auth, quota claim,
 * response and event write are the real ones. Returns the `abort` calls it saw.
 */
function stubGateway(
  behaviour: { aborted?: boolean; quota?: boolean } = {}
): { sessionId: string; operationId?: string }[] {
  const calls: { sessionId: string; operationId?: string }[] = [];
  const gateway = {
    claimQuota: async () => ({
      allowed: behaviour.quota ?? true,
      retryAfterSeconds: 1,
    }),
    abort: async (input: { sessionId: string; operationId?: string }) => {
      calls.push(input);
      return behaviour.aborted ?? true;
    },
  };
  (globalThis as { __CF_ENV__?: unknown }).__CF_ENV__ = {
    SESSION: {
      idFromName: (name: string) => name,
      get: () => gateway,
    },
  };
  return calls;
}

let callCount = 0;

/** A fresh `x-forwarded-for` per call: the IP bucket is a 500 ms per-path map. */
async function abort(
  sessionId: string,
  opts: { cookie?: string | null; body?: unknown } = {}
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-forwarded-for': `203.0.113.${++callCount}`,
  };
  if (opts.cookie !== null) headers.cookie = opts.cookie ?? cookie;
  return POST({
    request: new Request(
      `http://localhost:3000/api/agent/sessions/${sessionId}/abort`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(opts.body ?? {}),
      }
    ),
    params: { id: sessionId },
  });
}

async function aborts(): Promise<{ detail: string | null; source: string }[]> {
  return db()
    .select()
    .from(schema.userEvent)
    .where(
      and(
        eq(schema.userEvent.userId, 'u1'),
        eq(schema.userEvent.kind, ABORT_KIND)
      )
    );
}

const detailOf = (row: { detail: string | null }) =>
  JSON.parse(row.detail ?? '{}');

test('a stop is recorded with the session and what it actually stopped', async () => {
  const calls = stubGateway({ aborted: true });
  const res = await abort('sess-1');
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).data, { aborted: true });
  assert.deepEqual(calls, [{ sessionId: 'sess-1', operationId: undefined }]);

  const rows = await aborts();
  const row = rows.find((r) => detailOf(r).sessionId === 'sess-1');
  assert.ok(row, 'the abort wrote an event');
  assert.deepEqual(detailOf(row), { sessionId: 'sess-1', aborted: true });
  assert.equal(row.source, 'server');
});

test('a stop that aborted nothing still records, with the operation id', async () => {
  stubGateway({ aborted: false });
  const res = await abort('sess-2', { body: { operationId: 'op-2' } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).data, { aborted: false });

  const row = (await aborts()).find((r) => detailOf(r).sessionId === 'sess-2');
  assert.ok(row, 'aborted=false is the case support has to see');
  assert.deepEqual(detailOf(row), {
    sessionId: 'sess-2',
    aborted: false,
    operationId: 'op-2',
  });
});

test('a signed-out or over-budget caller records nothing', async () => {
  const before = (await aborts()).length;

  stubGateway();
  const signedOut = await abort('sess-3', { cookie: null });
  assert.equal((await signedOut.json()).code, -1);

  stubGateway({ quota: false });
  assert.equal((await abort('sess-3')).status, 429);

  assert.equal(
    (await aborts()).length,
    before,
    'refused calls leave no audit trail'
  );
});
