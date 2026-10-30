import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { eq } from 'drizzle-orm';

// Isolated SQLite database; no application modules load before the env is set.
const directory = await mkdtemp(join(tmpdir(), 'tokenaissance-payment-test-'));
Object.assign(process.env, {
  DATABASE_PROVIDER: 'sqlite',
  DATABASE_URL: `file:${directory}/test.db`,
  AUTH_SECRET: 'isolated-payment-test-secret-not-a-real-credential',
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
const { credit, order, subscription, user } =
  await import('../src/config/db/schema');
const { settleCheckoutOrder, handleSubscriptionRenewal } =
  await import('../src/modules/payment/service');
const { consume, getBalance, grant } =
  await import('../src/modules/credits/service');

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

const userId = 'user-1';
await db()
  .insert(user)
  .values({ id: userId, name: 'Buyer', email: 'buyer@example.test' });

async function createOrder(orderNo: string, sessionId: string) {
  await db()
    .insert(order)
    .values({
      id: `id-${orderNo}`,
      orderNo,
      userId,
      userEmail: 'buyer@example.test',
      status: 'created',
      amount: 2900,
      currency: 'usd',
      productId: 'pro_monthly',
      paymentType: 'subscription',
      paymentProvider: 'stripe',
      paymentSessionId: sessionId,
      checkoutInfo: '{}',
      creditsAmount: 1000,
      creditsValidDays: 30,
    });
}

const DAY = 86_400_000;
function checkoutSession(sessionId: string, status = 'paid') {
  const start = new Date('2026-10-01T00:00:00Z');
  return {
    paymentStatus: status,
    paymentResult: { id: sessionId },
    paymentInfo: { transactionId: `pi_${sessionId}`, paidAt: start },
    subscriptionId: `sub_${sessionId}`,
    subscriptionResult: {},
    subscriptionInfo: {
      status: 'active',
      amount: 2900,
      currency: 'usd',
      interval: 'month',
      intervalCount: 1,
      currentPeriodStart: start,
      currentPeriodEnd: new Date(start.getTime() + 30 * DAY),
    },
  };
}

async function readOrder(orderNo: string) {
  const [row] = await db()
    .select()
    .from(order)
    .where(eq(order.orderNo, orderNo));
  return row;
}

// Local SQLite can't run two write transactions at once (the second gets
// SQLITE_BUSY), so replay the race deterministically: every request read the
// order while it was still unpaid, then settles from that stale snapshot.
test('webhook and callback racing on one order grant credits and create the subscription once', async () => {
  await createOrder('ORD-RACE', 'cs_race');
  const stale = await readOrder('ORD-RACE');
  assert.equal(stale.status, 'created');

  for (let i = 0; i < 3; i++) {
    await settleCheckoutOrder(stale, checkoutSession('cs_race'), 'stripe');
  }

  const row = await readOrder('ORD-RACE');
  assert.equal(row.status, 'paid');
  assert.ok(row.subscriptionNo, 'order links to its subscription');
  const credits = await db()
    .select()
    .from(credit)
    .where(eq(credit.orderNo, 'ORD-RACE'));
  assert.equal(credits.length, 1);
  assert.equal(credits[0].credits, 1000);
  const subs = await db()
    .select()
    .from(subscription)
    .where(eq(subscription.subscriptionId, 'sub_cs_race'));
  assert.equal(subs.length, 1);
  assert.equal(subs[0].subscriptionNo, row.subscriptionNo);
});

test('a late failure event from a stale read never downgrades a paid order', async () => {
  const stale = { ...(await readOrder('ORD-RACE')), status: 'created' };
  await settleCheckoutOrder(
    stale,
    checkoutSession('cs_race', 'failed'),
    'stripe'
  );
  assert.equal((await readOrder('ORD-RACE')).status, 'paid');
});

test('duplicate renewal deliveries for one period create one renewal order and one grant', async () => {
  const [sub] = await db()
    .select()
    .from(subscription)
    .where(eq(subscription.subscriptionId, 'sub_cs_race'));
  const nextStart = new Date(sub.currentPeriodEnd!.getTime());
  const renewal = (transactionId: string) => ({
    paymentStatus: 'paid',
    paymentResult: { id: 'in_renew' },
    paymentInfo: { transactionId, paidAt: nextStart },
    subscriptionId: 'sub_cs_race',
    subscriptionInfo: {
      currentPeriodStart: nextStart,
      currentPeriodEnd: new Date(nextStart.getTime() + 30 * DAY),
    },
  });
  // The same invoice delivered twice (retry), then again under a different
  // event/transaction id — which slips past the transactionId check.
  await handleSubscriptionRenewal(renewal('pi_renew_1'), 'stripe');
  await handleSubscriptionRenewal(renewal('pi_renew_1'), 'stripe');
  await handleSubscriptionRenewal(renewal('pi_renew_1b'), 'stripe');

  const renewals = await db()
    .select()
    .from(order)
    .where(eq(order.paymentType, 'renew'));
  assert.equal(renewals.length, 1);
  const grants = await db()
    .select()
    .from(credit)
    .where(eq(credit.orderNo, renewals[0].orderNo));
  assert.equal(grants.length, 1);
  const [updated] = await db()
    .select()
    .from(subscription)
    .where(eq(subscription.subscriptionId, 'sub_cs_race'));
  assert.equal(updated.currentPeriodStart!.getTime(), nextStart.getTime());

  // The following period still renews normally.
  const later = new Date(nextStart.getTime() + 30 * DAY);
  await handleSubscriptionRenewal(
    {
      ...renewal('pi_renew_2'),
      subscriptionInfo: {
        currentPeriodStart: later,
        currentPeriodEnd: new Date(later.getTime() + 30 * DAY),
      },
    },
    'stripe'
  );
  const all = await db()
    .select()
    .from(order)
    .where(eq(order.paymentType, 'renew'));
  assert.equal(all.length, 2);
});

// Settlement and the prompt charge both pass a stable `transactionNo`, so the
// ledger's unique key — not the caller's memory — is what makes a replay free.
// This is the path a retried POST /api/agent/settle takes.
test('a replayed consume with a transaction number debits once', async () => {
  const key = 'agent_settle:op-replayed';
  await grant({ userId, credits: 10, description: 'settlement seed' });
  const before = await getBalance(userId);

  const first = await consume({
    userId,
    credits: 4,
    scene: 'agent_prompt',
    description: 'Agent tokens (4000)',
    transactionNo: key,
  });
  assert.equal(first.success, true);
  assert.equal(first.duplicate, undefined);
  assert.equal(await getBalance(userId), before - 4);

  // Three replays: accepted, marked duplicate, and the balance does not move.
  for (let i = 0; i < 3; i++) {
    const replay = await consume({
      userId,
      credits: 4,
      scene: 'agent_prompt',
      description: 'Agent tokens (4000)',
      transactionNo: key,
    });
    assert.equal(replay.success, true);
    assert.equal(replay.duplicate, true);
  }
  assert.equal(await getBalance(userId), before - 4);

  const rows = await db()
    .select()
    .from(credit)
    .where(eq(credit.transactionNo, key));
  assert.equal(rows.length, 1, 'one ledger row for one settlement');
  assert.equal(rows[0].credits, -4);
});

test('a replayed grant with a transaction number credits once', async () => {
  const key = 'agent_refund:op-replayed';
  const before = await getBalance(userId);

  const first = await grant({
    userId,
    credits: 4,
    scene: 'refund',
    description: 'Agent prompt refund',
    transactionNo: key,
  });
  const replay = await grant({
    userId,
    credits: 4,
    scene: 'refund',
    description: 'Agent prompt refund',
    transactionNo: key,
  });

  assert.equal(replay.id, first.id, 'the replay returns the original row');
  assert.equal(await getBalance(userId), before + 4);
  const rows = await db()
    .select()
    .from(credit)
    .where(eq(credit.transactionNo, key));
  assert.equal(rows.length, 1, 'one ledger row for one refund');
});
