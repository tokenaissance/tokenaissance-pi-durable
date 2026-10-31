/**
 * The `computer` gate, resolved where the config table is reachable.
 *
 * Layer: Interface Adapters. Mirrors `exec-gate.ts`: the Durable Object cannot
 * read the config table (the config service reaches bindings through the request
 * isolate's `globalThis.__CF_ENV__`, and an object is constructed without going
 * through `src/server.ts`). So the signed-in request decides, once per prompt,
 * and hands the boolean to `submit`.
 *
 * Two rules, both conservative:
 * - an empty allowlist is nobody, not everybody;
 * - an unreadable config is `false`, never `true`.
 *
 * `computerAllowedFor` is the decision alone (config + identity in, boolean
 * out); `computerAllowedForUser` is the adapter the route calls, which reads the
 * config table and maps a read failure to "off".
 */
import { getAllConfigs } from '@/modules/config/service';

/** Settings keys, matched by `src/modules/config/settings.ts`. */
export const COMPUTER_ENABLED_KEY = 'agent_computer_enabled';
export const COMPUTER_ALLOWLIST_KEY = 'agent_computer_allowlist';

/** Values that count as "on". Anything else, including unset, is off. */
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

/** True only for an explicit, recognised "on" value. */
function configEnabled(raw: unknown): boolean {
  return typeof raw === 'string' && TRUE_VALUES.has(raw.trim().toLowerCase());
}

/**
 * The allowlist as lowercase entries.
 *
 * Comma-separated because that is what an admin types into the one text field;
 * both emails and user ids are accepted, so an operator can grant one person
 * without looking their id up.
 */
function allowlistEntries(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export interface ComputerGateInput {
  /** `agent_computer_enabled` from the config table. */
  readonly enabled: unknown;
  /** `agent_computer_allowlist` from the config table. */
  readonly allowlist: unknown;
  readonly userId: string;
  readonly email?: string | null;
}

/** Whether this user may use the workspace-backed file tools. */
export function computerAllowedFor({
  enabled,
  allowlist,
  userId,
  email,
}: ComputerGateInput): boolean {
  if (!configEnabled(enabled)) return false;

  const allowed = new Set(allowlistEntries(allowlist));
  if (allowed.size === 0) return false;

  if (userId && allowed.has(userId.trim().toLowerCase())) return true;
  if (email && allowed.has(email.trim().toLowerCase())) return true;
  return false;
}

/**
 * The gate for the signed-in user, read from the config table.
 *
 * The Durable Object never calls this: the request path resolves it and passes
 * the answer to `submit`, so the object needs no access to D1.
 */
export async function computerAllowedForUser(user: {
  readonly id: string;
  readonly email?: string | null;
}): Promise<boolean> {
  try {
    const configs = await getAllConfigs();
    return computerAllowedFor({
      enabled: configs[COMPUTER_ENABLED_KEY],
      allowlist: configs[COMPUTER_ALLOWLIST_KEY],
      userId: user.id,
      email: user.email,
    });
  } catch {
    return false;
  }
}
