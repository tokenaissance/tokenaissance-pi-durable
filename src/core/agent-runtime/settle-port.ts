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

import type {
  SettleIntent,
  SettlePort,
  SettleResult,
} from '@/modules/agent/ports/settle';

import type { Env } from './env';

const SETTLE_URL = 'https://settle.internal/api/agent/settle';

/**
 * Whether a refused status may succeed if the same intent is posted again.
 *
 * A 5xx is the server failing, not the intent being wrong; 408 and 429 are
 * explicit "later" answers. Every other refusal — a 3xx, or a 4xx such as a
 * bad or missing `x-agent-settle` — will answer the same way next time.
 */
function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** The Worker's own request path, over the self service binding. */
export class ServiceBindingSettle implements SettlePort {
  constructor(
    private readonly self: NonNullable<Env['SELF']>,
    private readonly secret: string
  ) {}

  async post(intent: SettleIntent): Promise<SettleResult> {
    try {
      const response = await this.self.fetch(SETTLE_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-settle': this.secret,
        },
        body: JSON.stringify(intent),
      });
      // Only 2xx means the credits were committed. Anything else keeps the
      // intent, but the reason decides whether it is worth retrying.
      if (response.status >= 200 && response.status < 300) return { ok: true };
      return {
        ok: false,
        retryable: retryableStatus(response.status),
        reason: `http ${response.status}`,
      };
    } catch (error) {
      // A service binding that could not be reached is transport, not refusal.
      return {
        ok: false,
        retryable: true,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

/**
 * Used when the deployment has not wired settlement: the reservation stands.
 *
 * The failure is retryable because a later isolate may be built with the
 * bindings (a redeploy recycles this object and reconstructs the port), so the
 * intent is worth keeping until the drainer's deadline rather than dropping a
 * charge on a configuration that may only be temporarily absent.
 */
export class NoopSettle implements SettlePort {
  async post(_intent: SettleIntent): Promise<SettleResult> {
    return {
      ok: false,
      retryable: true,
      reason: 'settlement is not configured',
    };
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
