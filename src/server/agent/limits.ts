// Per-user quotas for the agent endpoints.
//
// Layer: Interface Adapters (server side). The drawing's M3 接入层 lists 配额
// next to auth and routing: the agent can spend model tokens and run commands, so
// an unthrottled user is a cost and abuse problem, not just a fairness one.
//
// Two buckets per request: the client IP before auth (stops an unauthenticated
// flood) and the user id after auth (stops one account sidestepping the IP bucket
// by switching networks). Both come from `enforceMinIntervalRateLimit`, so the
// behaviour and the 429 body match the rest of the template.
import type { QuotaKind } from '@/modules/agent/ports';
import { enforceMinIntervalRateLimit } from '@/lib/rate-limit';

/** Intervals in ms, chosen per endpoint cost rather than as one blanket value. */
export const AGENT_QUOTA = {
  /** Creating a session is cheap but a scripted client can loop on it. */
  createSession: 3_000,
  /** A submission spends model tokens and may run tools: the tightest bucket. */
  submit: 2_000,
  /** Opening the event stream is cheap; reconnects must not turn into a loop. */
  watch: 1_000,
  /** Abort is a safety valve, so it is allowed to be frequent. */
  abort: 500,
} as const;

/**
 * The interval for one budget bucket.
 *
 * The switch is the completeness check: `QuotaKind` is a closed union, so
 * adding a kind fails compilation here until its interval is chosen. Two kinds
 * may share an interval (`abort` and `delete` are both safety valves) but they
 * stay separate storage keys, because each is its own bucket in the object.
 */
export function agentQuotaInterval(kind: QuotaKind): number {
  switch (kind) {
    case 'create':
      return AGENT_QUOTA.createSession;
    case 'submit':
      return AGENT_QUOTA.submit;
    case 'watch':
      return AGENT_QUOTA.watch;
    case 'abort':
    case 'delete':
      return AGENT_QUOTA.abort;
    default:
      return assertNever(kind);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled agent quota kind: ${String(value)}`);
}

/**
 * Apply a quota bucket.
 *
 * Returns the 429 response when the caller is over budget, or null to continue.
 * The IP bucket runs first; the user bucket is applied once the caller is known.
 */
export function limitAgentRequest(
  request: Request,
  prefix: string,
  intervalMs: number,
  userId?: string
): Response | null {
  return enforceMinIntervalRateLimit(request, {
    intervalMs,
    keyPrefix: `agent:${prefix}`,
    ...(userId ? { extraKey: userId } : {}),
  });
}

/**
 * The 429 for a denied claim, shaped like the template's limiter so clients (and
 * the smoke test) see one contract.
 */
export function quotaResponse(retryAfterSeconds: number): Response {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  return Response.json(
    {
      error: 'too_many_requests',
      message: `Please retry after ${seconds}s.`,
    },
    {
      status: 429,
      headers: {
        'cache-control': 'no-store',
        'retry-after': String(seconds),
      },
    }
  );
}

/**
 * Claim the per-user budget, falling back to the in-isolate map.
 *
 * A Durable Object that was already warm keeps the class code it loaded, so for a
 * while after adding a method here the object answers
 * `The RPC receiver does not implement the method "claimQuota"`. That is a normal
 * rollout window, not a bug worth a 500: the tighter in-isolate bucket still bounds
 * this instance, and the next activation of the object uses the new code.
 */
export async function claimUserQuota(
  gateway: {
    claimQuota(
      kind: QuotaKind,
      intervalMs: number
    ): Promise<{ allowed: boolean; retryAfterSeconds?: number }>;
  },
  request: Request,
  kind: QuotaKind,
  userId: string
): Promise<Response | null> {
  const intervalMs = agentQuotaInterval(kind);
  try {
    const claim = await gateway.claimQuota(kind, intervalMs);
    return claim.allowed ? null : quotaResponse(claim.retryAfterSeconds ?? 1);
  } catch (error) {
    if (!/does not implement the method/i.test(String(error))) throw error;
    return limitAgentRequest(request, kind, intervalMs, userId);
  }
}
