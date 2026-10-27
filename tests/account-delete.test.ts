// Deleting an account's rows, and only that account's rows.
//
// The agent half runs against a real Durable Object (`tests/workers/purge.test.ts`);
// this is the database half. Rows are inserted across several tables because the
// failure this guards against is a half-deletion: the user row gone, the credits and
// events still naming a user id that no longer exists.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { eq } from 'drizzle-orm';

// Isolated SQLite DB; no application modules load before the env is set.
const directory = await mkdtemp(
  join(tmpdir(), 'tokenaissance-account-delete-')
);
Object.assign(process.env, {
  DATABASE_PROVIDER: 'sqlite',
  DATABASE_URL: `file:${directory}/test.db`,
  AUTH_SECRET: 'isolated-account-delete-secret-not-a-real-credential',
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
const { deleteAccountRows } = await import('../src/modules/account/service');

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

const GONE = 'doomed-user';
const KEPT = 'kept-user';

await db()
  .insert(schema.user)
  .values([
    { id: GONE, name: 'Gone', email: 'gone@example.test' },
    { id: KEPT, name: 'Kept', email: 'kept@example.test' },
  ]);
await db()
  .insert(schema.session)
  .values([
    { id: 's-gone', token: 't1', userId: GONE, expiresAt: new Date() },
    { id: 's-kept', token: 't2', userId: KEPT, expiresAt: new Date() },
  ]);
await db()
  .insert(schema.account)
  .values([
    {
      id: 'a-gone',
      accountId: GONE,
      providerId: 'credential',
      userId: GONE,
    },
    {
      id: 'a-kept',
      accountId: KEPT,
      providerId: 'credential',
      userId: KEPT,
    },
  ]);
await db()
  .insert(schema.userEvent)
  .values([
    {
      id: 'e-gone',
      userId: GONE,
      kind: 'agent_session_created',
      detail: '{}',
      source: 'server',
      createdAt: new Date(),
    },
    {
      id: 'e-kept',
      userId: KEPT,
      kind: 'agent_session_created',
      detail: '{}',
      source: 'server',
      createdAt: new Date(),
    },
  ]);
await db().insert(schema.credit).values({
  id: 'c-gone',
  userId: GONE,
  userEmail: 'gone@example.test',
  transactionNo: 'tx-1',
  transactionType: 'grant',
  transactionScene: 'test',
  credits: 10,
  remainingCredits: 10,
  status: 'active',
});

test('every row that names the user is deleted, and the user row with them', async () => {
  const result = await deleteAccountRows(GONE);

  assert.equal(result.user, true);
  assert.ok(
    result.deleted >= 4,
    `expected several rows, got ${result.deleted}`
  );

  for (const [label, rows] of [
    [
      'user',
      await db().select().from(schema.user).where(eq(schema.user.id, GONE)),
    ],
    [
      'session',
      await db()
        .select()
        .from(schema.session)
        .where(eq(schema.session.userId, GONE)),
    ],
    [
      'account',
      await db()
        .select()
        .from(schema.account)
        .where(eq(schema.account.userId, GONE)),
    ],
    [
      'user_event',
      await db()
        .select()
        .from(schema.userEvent)
        .where(eq(schema.userEvent.userId, GONE)),
    ],
    [
      'credit',
      await db()
        .select()
        .from(schema.credit)
        .where(eq(schema.credit.userId, GONE)),
    ],
  ] as const) {
    assert.equal(rows.length, 0, `${label} still has rows`);
  }
});

test('another account is untouched', async () => {
  const users = await db()
    .select()
    .from(schema.user)
    .where(eq(schema.user.id, KEPT));
  const sessions = await db()
    .select()
    .from(schema.session)
    .where(eq(schema.session.userId, KEPT));
  const events = await db()
    .select()
    .from(schema.userEvent)
    .where(eq(schema.userEvent.userId, KEPT));

  assert.equal(users.length, 1);
  assert.equal(sessions.length, 1);
  assert.equal(events.length, 1);
});
