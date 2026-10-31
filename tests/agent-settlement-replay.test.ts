// Settlement replay and refund idempotency, through the real route handlers.
//
// Two P0s live here. A settlement POST that is retried must return the plan the
// first POST recorded, not price the run again against a balance the customer
// has since spent (or topped up). And a submit that charged before it failed
// must get its reservation back exactly once, through the debit's own ledger
// row rather than an unrelated grant.
//
// The routes, auth, credits and events are real; only the session object is a
// stub. The database is an isolated SQLite file.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { and, eq } from 'drizzle-orm';

// Isolated SQLite DB; no application modules load before the env is set.
const directory = await mkdtemp(
  join(tmpdir(), 'tokenaissance-settlement-replay-')
);
const settleSecret = 'isolated-settlement-replay-secret';
Object.assign(process.env, {
  DATABASE_PROVIDER: 'sqlite',
  DATABASE_URL: `file:${directory}/test.db`,
  AUTH_SECRET: 'isolated-settlement-replay-auth-secret-not-a-real-credential',
  NODE_ENV: 'test',
  VITE_APP_URL: 'http://localhost:3000',
  AGENT_SETTLE_SECRET: settleSecret,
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
const { Route: settleRoute } = await import('../src/routes/api/agent/settle');
const { Route: messagesRoute } =
  await import('../src/routes/api/agent/sessions/$id/messages');
const { reservationKey, settleKey } =
  await import('../src/modules/agent/domain');
const { consume, getBalance, grant } =
  await import('../src/modules/credits/service');
const { chargeAgentPrompt, promptPriceFromConfig } =
  await import('../src/server/agent/billing');
const { saveConfigs } = await import('../src/modules/config/service');

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

const settlePOST = (settleRoute.options as any).server.handlers.POST;
const messagesPOST = (messagesRoute.options as any).server.handlers.POST;

let settleCalls = 0;

async function postSettle(body: Record<string, unknown>) {
  const response = await settlePOST({
    request: new Request('http://localhost:3000/api/agent/settle', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agent-settle': settleSecret,
        'x-forwarded-for': `198.51.100.${++settleCalls}`,
      },
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, body: await response.json() };
}

function shortfallEvents(userId: string) {
  return db()
    .select()
    .from(schema.userEvent)
    .where(
      and(
        eq(schema.userEvent.userId, userId),
        eq(schema.userEvent.kind, 'agent_tokens_shortfall')
      )
    );
}

test('a replayed settlement echoes the recorded plan, not the live balance', async () => {
  const userId = 'settle-replay-user';
  await db()
    .insert(schema.user)
    .values({ id: userId, name: 'Replay', email: 'replay@example.test' });
  await grant({ userId, credits: 10 });

  const intent = {
    userId,
    sessionId: 'session-1',
    operationId: 'operation-1',
    tokens: 5000,
    watermark: 5000,
    reserved: 1,
  };

  const first = await postSettle(intent);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.data, { charged: 4, owed: 5, shortfall: 0 });
  assert.equal(await getBalance(userId), 6);

  // The customer spends everything before the retry reaches the worker. The
  // retry used to see an empty balance, charge nothing again and record a
  // shortfall the first settlement never had.
  assert.equal((await consume({ userId, credits: 6 })).success, true);
  assert.equal(await getBalance(userId), 0);

  // A different body proves the arithmetic is not run again: only the recorded
  // plan can answer the same operation id.
  const replay = await postSettle({ ...intent, tokens: 99_000 });
  assert.equal(replay.status, 200);
  assert.deepEqual(
    replay.body.data,
    { charged: 4, owed: 5, shortfall: 0 },
    'the first settlement is the only answer for this operation'
  );
  assert.equal(await getBalance(userId), 0, 'a replay moves no credits');
  assert.equal(
    (await shortfallEvents(userId)).length,
    0,
    'a replay invents no shortfall'
  );

  const settlementRows = await db()
    .select()
    .from(schema.credit)
    .where(
      eq(
        schema.credit.transactionNo,
        settleKey(userId, 'session-1', 'operation-1')
      )
    );
  assert.equal(settlementRows.length, 1, 'one settlement row, not two');
});

test('a settlement that charged nothing is recorded, so a retry cannot price it', async () => {
  const userId = 'settle-short-user';
  await db()
    .insert(schema.user)
    .values({ id: userId, name: 'Short', email: 'short@example.test' });
  // No credits at settlement: the reservation was the last one. The run still
  // owes its remainder, and there is no debit row to carry the plan.
  const intent = {
    userId,
    sessionId: 'session-2',
    operationId: 'operation-2',
    tokens: 5000,
    watermark: 5000,
    reserved: 1,
  };

  const first = await postSettle(intent);
  assert.deepEqual(first.body.data, { charged: 0, owed: 5, shortfall: 4 });
  assert.equal(await getBalance(userId), 0);
  assert.equal((await shortfallEvents(userId)).length, 1);

  // The customer tops up. A replay used to charge the remainder from the new
  // balance and record a second shortfall.
  await grant({ userId, credits: 10 });
  const replay = await postSettle(intent);
  assert.deepEqual(replay.body.data, { charged: 0, owed: 5, shortfall: 4 });
  assert.equal(await getBalance(userId), 10, 'the top-up is not spent');
  assert.equal(
    (await shortfallEvents(userId)).length,
    1,
    'one shortfall event per operation'
  );
});

test('an unset or unparsable prompt price charges the default and warns', async () => {
  // Capture the warning: a misconfigured deploy must be visible in the logs, not
  // look like a healthy free product.
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    // The config table has no `agent_credits_per_prompt` row in this suite.
    assert.deepEqual(promptPriceFromConfig(undefined), {
      credits: 1,
      free: false,
    });
    for (const broken of ['', 'abc', '-3', '1.5']) {
      assert.deepEqual(
        promptPriceFromConfig(broken),
        { credits: 1, free: false },
        `"${broken}" is not a price, so it is not free`
      );
    }
    // The one value that is deliberately free.
    assert.deepEqual(promptPriceFromConfig('0'), { credits: 0, free: true });

    // And the real config read reaches the same conclusion, not just the parser.
    const userId = 'price-default-user';
    await db()
      .insert(schema.user)
      .values({ id: userId, name: 'Default', email: 'default@example.test' });
    await grant({ userId, credits: 3 });
    const charge = await chargeAgentPrompt({
      userId,
      operationId: 'operation-default-price',
    });
    assert.deepEqual(
      {
        ok: charge.ok,
        credits: charge.credits,
        reserved: charge.reserved,
        created: charge.created,
        free: charge.free,
      },
      { ok: true, credits: 1, reserved: 1, created: true, free: false }
    );
    assert.equal(await getBalance(userId), 2, 'the default price was charged');
  } finally {
    console.warn = warn;
  }

  assert.ok(warnings.length >= 5, 'every bad value warned');
  assert.ok(
    warnings.every((line) => line.includes('billing.price_invalid')),
    warnings.join('\n')
  );
});

test('an explicit 0 makes the prompt and its settlement free', async () => {
  const userId = 'free-run-user';
  await db()
    .insert(schema.user)
    .values({ id: userId, name: 'Free', email: 'free@example.test' });
  await grant({ userId, credits: 3 });
  await saveConfigs({ agent_credits_per_prompt: '0' });

  try {
    const charge = await chargeAgentPrompt({
      userId,
      operationId: 'operation-free',
    });
    assert.equal(charge.ok, true);
    assert.equal(charge.free, true, 'an explicit 0 is the free switch');
    assert.equal(charge.credits, 0);
    assert.equal(charge.reserved, 0);
    assert.equal(await getBalance(userId), 3, 'a free prompt takes nothing');
    assert.equal(
      (
        await db()
          .select()
          .from(schema.credit)
          .where(
            eq(
              schema.credit.transactionNo,
              reservationKey(userId, 'operation-free')
            )
          )
      ).length,
      0,
      'a free prompt writes no reservation row'
    );

    // The prompt's decision travels with the settle intent: the DO forwards
    // `charge.free`, and the route/domain side must agree with it.
    const intent = {
      userId,
      sessionId: 'session-free',
      operationId: 'operation-free',
      tokens: 5000,
      watermark: 5000,
      reserved: 0,
      freeRun: charge.free,
    };
    const first = await postSettle(intent);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.data, {
      charged: 0,
      owed: 0,
      shortfall: 0,
    });

    // A replay — even with a different token count — must stay at zero.
    const replay = await postSettle({
      ...intent,
      tokens: 99_000,
      watermark: 99_000,
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body.data, {
      charged: 0,
      owed: 0,
      shortfall: 0,
    });

    assert.equal(await getBalance(userId), 3, 'no credits moved');
    assert.equal((await shortfallEvents(userId)).length, 0, 'no shortfall');
    assert.equal(
      (
        await db()
          .select()
          .from(schema.credit)
          .where(
            eq(
              schema.credit.transactionNo,
              settleKey(userId, 'session-free', 'operation-free')
            )
          )
      ).length,
      0,
      'a free settlement records no row'
    );
  } finally {
    // Later tests in this file exercise the paid path.
    await saveConfigs({ agent_credits_per_prompt: '1' });
  }
});

/** The session object is stubbed; auth, quota, credits and events are real. */
function stubFailingGateway(): { submitted: unknown[] } {
  const submitted: unknown[] = [];
  (globalThis as { __CF_ENV__?: unknown }).__CF_ENV__ = {
    SESSION: {
      idFromName: (name: string) => name,
      get: () => ({
        claimQuota: async () => ({ allowed: true }),
        submit: async (input: unknown) => {
          submitted.push(input);
          throw new Error('workspace sync failed');
        },
      }),
    },
  };
  return { submitted };
}

const refundUserId = 'refund-user';
let cookie = '';

// Setup goes in a hook, not at module level: `node --test` starts a test as
// soon as it is registered, so a top-level await placed after the first tests
// would race them.
before(async () => {
  await db()
    .insert(schema.user)
    .values({ id: refundUserId, name: 'Refund', email: 'refund@example.test' });
  await db()
    .insert(schema.account)
    .values({
      id: `${refundUserId}-password`,
      accountId: refundUserId,
      userId: refundUserId,
      providerId: 'credential',
      password: await hashPassword('refund-test-password-123'),
    });
  const signedIn = await getAuth().api.signInEmail({
    body: {
      email: 'refund@example.test',
      password: 'refund-test-password-123',
    },
    asResponse: true,
    headers: new Headers({ Origin: 'http://localhost:3000' }),
  });
  assert.equal(signedIn.status, 200);
  cookie = signedIn.headers
    .getSetCookie()
    .map((value: string) => value.split(';')[0])
    .join('; ');
});

let messageCalls = 0;

async function postMessage(operationId: string) {
  const response = await messagesPOST({
    request: new Request(
      'http://localhost:3000/api/agent/sessions/session-3/messages',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie,
          'x-forwarded-for': `192.0.2.${++messageCalls}`,
        },
        body: JSON.stringify({ text: 'run the tool', operationId }),
      }
    ),
    params: { id: 'session-3' },
  });
  return {
    status: response.status,
    body: await response.json(),
  };
}

test('a failed submit returns the reservation once, and a replay returns nothing', async () => {
  await grant({ userId: refundUserId, credits: 5 });
  const { submitted } = stubFailingGateway();

  const first = await postMessage('operation-refund');
  assert.equal(first.body.code, -1, 'the submit failure reaches the caller');
  assert.equal(submitted.length, 1);
  assert.equal(await getBalance(refundUserId), 5, 'the reservation came back');

  const replay = await postMessage('operation-refund');
  assert.equal(replay.body.code, -1);
  assert.equal(submitted.length, 2, 'the retry still tried to submit');
  assert.equal(
    await getBalance(refundUserId),
    5,
    'a replay does not refund the reservation a second time'
  );

  // The refund is the reservation's own row, revoked — not a second grant
  // unrelated to the debit. A `grant` refund leaves a `refund`-scene row and
  // leaves the original grant short.
  const credits: (typeof schema.credit.$inferSelect)[] = await db()
    .select()
    .from(schema.credit)
    .where(eq(schema.credit.userId, refundUserId));
  assert.equal(
    credits.filter((row) => row.transactionScene === 'refund').length,
    0,
    'no unrelated refund grant was created'
  );
  const reservation = credits.find(
    (row) =>
      row.transactionNo === reservationKey(refundUserId, 'operation-refund')
  );
  assert.equal(reservation?.status, 'deleted', 'the debit row is the claim');
  const sourceGrant = credits.find(
    (row) => row.transactionType === 'grant' && row.credits === 5
  );
  assert.equal(
    sourceGrant?.remainingCredits,
    5,
    'the consumed credits are back'
  );
});
