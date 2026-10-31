/**
 * Who may run model-written code, from configuration.
 *
 * Layer: Entities. This is the decision only — the deployment's bindings, the
 * admin setting and the signed-in user are all inputs.
 *
 * Default off, twice: `agent_exec_enabled` must be truthy *and* the allowlist
 * must name the user (email or id). An empty allowlist means nobody, not
 * everybody — a switch flipped on by mistake must not open the tool to every
 * account.
 */

export const EXEC_ENABLED_KEY = 'agent_exec_enabled';
export const EXEC_ALLOWLIST_KEY = 'agent_exec_allowlist';

/** Values that count as "on". Anything else, including unset, is off. */
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

/** True only for an explicit, recognised "on" value. */
export function execConfigEnabled(raw: unknown): boolean {
  return typeof raw === 'string' && TRUE_VALUES.has(raw.trim().toLowerCase());
}

/**
 * The allowlist as lowercase entries.
 *
 * Comma-separated because that is what an admin can type into the one text
 * field; both emails and user ids are accepted, so an operator can grant one
 * person without looking their id up.
 */
export function parseExecAllowlist(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

/** Whether this user may use the `exec` tool. */
export function execUserAllowed(
  configs: {
    readonly [EXEC_ENABLED_KEY]?: unknown;
    readonly [EXEC_ALLOWLIST_KEY]?: unknown;
  },
  user: { readonly userId: string; readonly email?: string }
): boolean {
  if (!execConfigEnabled(configs[EXEC_ENABLED_KEY])) return false;

  const allowed = new Set(parseExecAllowlist(configs[EXEC_ALLOWLIST_KEY]));
  if (allowed.size === 0) return false;

  if (user.userId && allowed.has(user.userId.trim().toLowerCase())) return true;
  if (user.email && allowed.has(user.email.trim().toLowerCase())) return true;
  return false;
}
