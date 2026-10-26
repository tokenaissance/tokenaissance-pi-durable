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
