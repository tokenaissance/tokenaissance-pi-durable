/**
 * SettlePort adapter (Frameworks & Drivers layer).
 *
 * The Durable Object cannot write the credit tables, so it posts the intent to
 * this Worker's own request path through the `SELF` service binding, with the
 * shared `AGENT_SETTLE_SECRET`. That secret is the authorization: the endpoint
 * prices the object's accounting, so a client that found it could pay nothing.
 *
 * Never throws: a settlement that could not be delivered must leave the intent
 * on disk for the drainer, not fail the run that already produced an answer.
 */

import type { SettleIntent, SettlePort } from '@/modules/agent/ports/settle';

import type { Env } from './env';

const SETTLE_URL = 'https://settle.internal/api/agent/settle';

/** The Worker's own request path, over the self service binding. */
export class ServiceBindingSettle implements SettlePort {
  constructor(
    private readonly self: NonNullable<Env['SELF']>,
    private readonly secret: string
  ) {}

  async post(intent: SettleIntent): Promise<boolean> {
    try {
      const response = await this.self.fetch(SETTLE_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-settle': this.secret,
        },
        body: JSON.stringify(intent),
      });
      // Only 2xx means the credits were committed. A 4xx/5xx leaves the intent
      // to be retried; treating it as accepted would drop the charge.
      return response.status >= 200 && response.status < 300;
    } catch {
      return false;
    }
  }
}

/** Used when the deployment has not wired settlement: the reservation stands. */
export class NoopSettle implements SettlePort {
  async post(_intent: SettleIntent): Promise<boolean> {
    return false;
  }
}

/**
 * Pick the adapter the bindings allow.
 *
 * Both `SELF` and `AGENT_SETTLE_SECRET` are required; without either, the
 * no-op keeps the previous behavior (a prompt still reserves its credit) and
 * `/api/health` reports `settle: false` so the gap is visible.
 */
export function createSettlePort(
  env: Pick<Env, 'SELF' | 'AGENT_SETTLE_SECRET'>
): SettlePort {
  return env.SELF && env.AGENT_SETTLE_SECRET
    ? new ServiceBindingSettle(env.SELF, env.AGENT_SETTLE_SECRET)
    : new NoopSettle();
}
