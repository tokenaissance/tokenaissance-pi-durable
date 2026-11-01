/**
 * Who may run model-written code, and with what CPU budget, from configuration.
 *
 * Layer: Entities. These are the decisions only — the deployment's bindings, the
 * admin settings and the signed-in user are all inputs.
 *
 * Default off, twice: `agent_exec_enabled` must be truthy *and* the allowlist
 * must name the user (email or id). An empty allowlist means nobody, not
 * everybody — a switch flipped on by mistake must not open the tool to every
 * account. `agent_exec_cpu_ms` is the deployment default for the budget; it is
 * not per-user.
 */

export const EXEC_ENABLED_KEY = 'agent_exec_enabled';
export const EXEC_ALLOWLIST_KEY = 'agent_exec_allowlist';
/** The deployment's default CPU budget for one `exec` run. Not per-user. */
export const EXEC_CPU_MS_KEY = 'agent_exec_cpu_ms';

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

/**
 * The default budget, and the value a missing or nonsensical setting falls back
 * to. Precedence, highest first: the model's own `cpuMs` → `agent_exec_cpu_ms` →
 * this number. Every value is clamped to [`MIN_EXEC_CPU_MS`, `MAX_EXEC_CPU_MS`].
 */
export const DEFAULT_EXEC_CPU_MS = 2_000;
export const MIN_EXEC_CPU_MS = 1;
/** Hard ceiling: callers may lower a budget, never raise it past this. */
export const MAX_EXEC_CPU_MS = 10_000;

/**
 * The single clamp rule for the whole exec path.
 *
 * A non-finite or non-positive value is the default; anything else is floored
 * and capped, never rejected — a run with a smaller budget than asked for is
 * still a run, while an error would only teach the model to retry.
 */
export function clampExecCpuMs(cpuMs: number): number {
  if (!Number.isFinite(cpuMs) || cpuMs <= 0) return DEFAULT_EXEC_CPU_MS;
  return Math.max(
    MIN_EXEC_CPU_MS,
    Math.min(Math.floor(cpuMs), MAX_EXEC_CPU_MS)
  );
}

/**
 * `agent_exec_cpu_ms` as a budget: missing, empty and unparsable all read as the
 * default rather than throwing, because a bad deployment setting must not fail
 * a prompt.
 */
export function parseExecCpuMs(raw: unknown): number {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const value =
    typeof raw === 'number' ? raw : text === '' ? Number.NaN : Number(text);
  return clampExecCpuMs(value);
}
