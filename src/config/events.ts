/**
 * Product events: things a user did that no other table records — hitting a
 * paywall, picking a plan, being flagged by risk checks. They land in the
 * `user_event` table and show in the admin user timeline (and to agents via
 * `users_timeline`) next to orders, credits and tasks.
 *
 * Register every kind here before using it:
 * - `tone`: timeline dot — green (money in), red (failure / risk), amber (the
 *   user moving toward paying), gray (default).
 * - `client: true` lets the browser report it with `track()` from
 *   `@/lib/track`. Leave it off for anything the user must not be able to
 *   fake (risk flags, anything money-related) and record those on the server
 *   with `recordEvent()` from `@/modules/events/service`.
 *
 * Label: add `admin.user_detail.timeline_<kind>` to messages/{en,zh}.json
 * (falls back to the kind itself).
 *
 * This file is imported by the browser bundle: no server imports here.
 */

export type EventTone = 'green' | 'red' | 'amber' | 'gray';

export interface EventDefinition {
  tone?: EventTone;
  /** Reportable from the browser via track(). */
  client?: boolean;
}

export const userEvents = {
  // Reported by PricingTable when a signed-in user clicks a plan's button.
  plan_selected: { tone: 'amber', client: true },
  // Call track('paywall_hit', { feature }) where a feature needs a paid plan
  // or more credits.
  paywall_hit: { tone: 'amber', client: true },
  // Server only: recordEvent({ userId, kind: 'risk_flagged', detail }).
  risk_flagged: { tone: 'red' },

  // Agent activity. Server only: a client must not be able to claim these.
  // `agent_prompt_submitted` is the amber one — it is what spends model tokens.
  agent_session_created: { tone: 'gray' },
  agent_prompt_submitted: { tone: 'amber' },
  // Written by the abort route (`sessions/$id/abort.ts`) with `{ sessionId,
  // aborted }`. `aborted: false` is still recorded: "asked to stop, nothing
  // was running" is what tells a dead button apart from a stop that worked.
  agent_run_aborted: { tone: 'red' },
  agent_session_deleted: { tone: 'gray' },
  // Tokens a run spent beyond what the credit balance could cover. The work is
  // already delivered, so this is a marker for support, not a block.
  agent_tokens_shortfall: { tone: 'red' },
} satisfies Record<string, EventDefinition>;

export type UserEventKind = keyof typeof userEvents;
export type ClientEventKind = {
  [K in UserEventKind]: (typeof userEvents)[K] extends { client: true }
    ? K
    : never;
}[UserEventKind];

export function getEventDefinition(kind: string): EventDefinition | undefined {
  return Object.prototype.hasOwnProperty.call(userEvents, kind)
    ? (userEvents as Record<string, EventDefinition>)[kind]
    : undefined;
}

/** Flat detail only: up to 10 keys, short strings, numbers or booleans. */
export type EventDetail = Record<string, string | number | boolean | null>;

export const EVENT_DETAIL_LIMITS = {
  maxKeys: 10,
  maxKeyLength: 40,
  maxStringLength: 200,
} as const;
