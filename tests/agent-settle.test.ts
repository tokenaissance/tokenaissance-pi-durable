/**
 * Settlement arithmetic and the settle port.
 *
 * Pure: no database, no network. The arithmetic decides what a finished run
 * costs after its reservation; the port decides whether the charge was
 * accepted (and must never throw, or a run that already answered would fail).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createSettlePort,
  NoopSettle,
  ServiceBindingSettle,
} from '../src/core/agent-runtime/settle-port';
import {
  planSettlement,
  refundKey,
  reservationKey,
  settleKey,
} from '../src/modules/agent/domain/settlement';

test('owed is the rate rounded up, with a minimum of one credit', () => {
  const owed = (tokens: number, rate = 1) =>
    planSettlement({ tokens, rate, reserved: 0, balance: 100 }).owed;

  assert.equal(owed(0), 1, 'an empty answer still costs the minimum');
  assert.equal(owed(1), 1);
  assert.equal(owed(1000), 1);
  assert.equal(owed(1001), 2);
  assert.equal(owed(1500), 2);
  assert.equal(owed(2500, 2), 5);
  assert.equal(owed(3000, 0.5), 2);
});

test('settlement charges only what the reservation did not cover', () => {
  // Owed 5, one reserved, balance enough: charge 4.
  assert.deepEqual(
    planSettlement({ tokens: 5000, rate: 1, reserved: 1, balance: 100 }),
    { owed: 5, charged: 4, shortfall: 0 }
  );
  // A reservation that covers the whole bill charges nothing.
  assert.deepEqual(
    planSettlement({ tokens: 3000, rate: 1, reserved: 3, balance: 100 }),
    { owed: 3, charged: 0, shortfall: 0 }
  );
  // Over-reserved (a higher per-prompt price) never creates a negative charge.
  assert.deepEqual(
    planSettlement({ tokens: 1000, rate: 1, reserved: 5, balance: 100 }),
    { owed: 1, charged: 0, shortfall: 0 }
  );
});

test('the balance caps the charge and the rest is a shortfall', () => {
  // Owed 5, reserved 1, only 2 credits left: charge 2, owe 2.
  assert.deepEqual(
    planSettlement({ tokens: 5000, rate: 1, reserved: 1, balance: 2 }),
    { owed: 5, charged: 2, shortfall: 2 }
  );
  // Exactly enough: no shortfall.
  assert.deepEqual(
    planSettlement({ tokens: 5000, rate: 1, reserved: 1, balance: 4 }),
    { owed: 5, charged: 4, shortfall: 0 }
  );
  // An empty or negative balance charges nothing and records the whole rest.
  assert.deepEqual(
    planSettlement({ tokens: 5000, rate: 1, reserved: 1, balance: 0 }),
    { owed: 5, charged: 0, shortfall: 4 }
  );
  assert.deepEqual(
    planSettlement({ tokens: 5000, rate: 1, reserved: 1, balance: -3 }),
    { owed: 5, charged: 0, shortfall: 4 }
  );
});

test('charged plus shortfall is always the uncovered part of the bill', () => {
  const cases = [
    { tokens: 0, rate: 1, reserved: 0, balance: 0 },
    { tokens: 1, rate: 1, reserved: 0, balance: 1 },
    { tokens: 1500, rate: 1, reserved: 1, balance: 1 },
    { tokens: 999, rate: 3, reserved: 0, balance: 100 },
    { tokens: 100_000, rate: 2, reserved: 7, balance: 13 },
    { tokens: 2000, rate: 1, reserved: 10, balance: 0 },
  ];
  for (const input of cases) {
    const { owed, charged, shortfall } = planSettlement(input);
    assert.ok(charged >= 0, `${JSON.stringify(input)}: charged >= 0`);
    assert.ok(shortfall >= 0, `${JSON.stringify(input)}: shortfall >= 0`);
    assert.equal(
      charged + shortfall,
      Math.max(0, owed - input.reserved),
      `${JSON.stringify(input)}: charged + shortfall`
    );
  }
});

test('the ledger key names the settlement, not the retry', () => {
  assert.equal(settleKey('u1', 's1', 'op-1'), 'agent_settle:u1:s1:op-1');
  assert.equal(settleKey('u1', 's1', 'op-1'), settleKey('u1', 's1', 'op-1'));
  assert.notEqual(settleKey('u1', 's1', 'op-1'), settleKey('u1', 's1', 'op-2'));
});

test('a free run owes nothing, whatever it spent', () => {
  // `freeRun` is the prompt's own decision (an explicitly configured `0`), so it
  // wins over the rate and the token count: a late settlement must agree with
  // the charge the prompt actually took (nothing).
  for (const tokens of [0, 1, 1000, 5000, 1_000_000]) {
    assert.deepEqual(
      planSettlement({
        tokens,
        rate: 3,
        reserved: 0,
        balance: 100,
        freeRun: true,
      }),
      { owed: 0, charged: 0, shortfall: 0 },
      `${tokens} tokens`
    );
  }
  // Without the flag the same input is billed normally.
  assert.deepEqual(
    planSettlement({ tokens: 5000, rate: 1, reserved: 0, balance: 100 }),
    { owed: 5, charged: 5, shortfall: 0 }
  );
});

const intent = {
  userId: 'user-1',
  sessionId: 'session-1',
  operationId: 'op-1',
  tokens: 1001,
  watermark: 1001,
  reserved: 1,
  freeRun: false,
};

function bindingThat(reply: () => Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  return {
    calls,
    binding: {
      fetch: async (input: string | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return reply();
      },
    },
  };
}

test('the service binding reports accepted only for a 2xx', async () => {
  for (const status of [200, 204, 299]) {
    const { binding } = bindingThat(async () => new Response(null, { status }));
    assert.deepEqual(
      await new ServiceBindingSettle(binding, 's3cret').post(intent),
      { ok: true }
    );
  }
});

test('a non-transient refusal is final, a 5xx or 408/429 is retryable', async () => {
  // The server understood the request and said no: posting it again cannot help.
  for (const status of [300, 400, 401, 403, 404, 422]) {
    const { binding } = bindingThat(async () => new Response(null, { status }));
    assert.deepEqual(
      await new ServiceBindingSettle(binding, 's3cret').post(intent),
      { ok: false, retryable: false, reason: `http ${status}` }
    );
  }
  // Transient even though they are 4xx, and every 5xx.
  for (const status of [408, 429, 500, 503]) {
    const { binding } = bindingThat(async () => new Response(null, { status }));
    assert.deepEqual(
      await new ServiceBindingSettle(binding, 's3cret').post(intent),
      { ok: false, retryable: true, reason: `http ${status}` }
    );
  }
});

test('the service binding posts the intent and the shared secret', async () => {
  const { calls, binding } = bindingThat(
    async () => new Response(null, { status: 200 })
  );
  await new ServiceBindingSettle(binding, 's3cret').post(intent);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://settle.internal/api/agent/settle');
  assert.equal(calls[0].init?.method, 'POST');
  const headers = calls[0].init?.headers as Record<string, string>;
  assert.equal(headers['x-agent-settle'], 's3cret');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), intent);
});

test('a transport failure is retryable, not a refusal', async () => {
  const { binding } = bindingThat(async () => {
    throw new Error('service binding unavailable');
  });
  assert.deepEqual(
    await new ServiceBindingSettle(binding, 's3cret').post(intent),
    { ok: false, retryable: true, reason: 'service binding unavailable' }
  );
});

test('without both bindings the no-op port keeps the intent instead of charging', async () => {
  // A redeploy that adds the binding is what fixes this, so it is worth a retry
  // until the drainer's deadline — unlike a server refusal.
  assert.deepEqual(await new NoopSettle().post(intent), {
    ok: false,
    retryable: true,
    reason: 'settlement is not configured',
  });
  assert.ok(createSettlePort({}) instanceof NoopSettle);
  assert.ok(
    createSettlePort({ SELF: { fetch: async () => new Response() } }) instanceof
      NoopSettle
  );
});

test('ledger keys are scoped by user and session, not just the client id', () => {
  // `operationId` is chosen by the client. With a bare `agent_settle:<op>` key, two
  // tenants using the same id would collide on the unique transaction_no and the
  // second one would read as "already paid".
  assert.notEqual(
    settleKey('user-a', 'session-1', 'op'),
    settleKey('user-b', 'session-1', 'op')
  );
  assert.notEqual(
    settleKey('user-a', 'session-1', 'op'),
    settleKey('user-a', 'session-2', 'op')
  );
  assert.equal(reservationKey('user-a', 'op'), 'agent_prompt:user-a:op');
  assert.equal(refundKey('user-a', 'op'), 'agent_refund:user-a:op');
});
