/**
 * The `exec` gate, resolved where the config table is reachable.
 *
 * Layer: Interface Adapters. The Durable Object cannot read the config table —
 * the config service reaches bindings through the request isolate's
 * `globalThis.__CF_ENV__`, and an object is constructed without going through
 * `src/server.ts`. So the signed-in request decides, once per prompt, and hands
 * the boolean to `submit`; an unreadable config is `false`, never `true`.
 *
 * The same applies to the deployment's default CPU budget: it is read here and
 * handed to `submit` as a number. A config read that fails is `DEFAULT_CPU_MS`,
 * because losing the setting must cost the default, not the prompt.
 */
import {
  DEFAULT_EXEC_CPU_MS,
  EXEC_ALLOWLIST_KEY,
  EXEC_CPU_MS_KEY,
  EXEC_ENABLED_KEY,
  execUserAllowed,
  parseExecCpuMs,
} from '@/modules/agent/domain/exec';
import { getAllConfigs } from '@/modules/config/service';

/** Whether the signed-in user may have the `exec` tool for this prompt. */
export async function execAllowedFor(user: {
  readonly id: string;
  readonly email?: string | null;
}): Promise<boolean> {
  try {
    const configs = await getAllConfigs();
    return execUserAllowed(
      {
        [EXEC_ENABLED_KEY]: configs[EXEC_ENABLED_KEY],
        [EXEC_ALLOWLIST_KEY]: configs[EXEC_ALLOWLIST_KEY],
      },
      { userId: user.id, email: user.email ?? undefined }
    );
  } catch {
    return false;
  }
}

/**
 * The deployment default for `exec`'s CPU budget, as one run's milliseconds.
 *
 * Precedence, highest first: the model's own `cpuMs` (applied by the tool) →
 * `agent_exec_cpu_ms` → `DEFAULT_CPU_MS` (2000). Every value is clamped to
 * [1, 10000]. Missing, empty, nonsensical or unreadable all resolve to 2000:
 * a bad setting degrades to the built-in default instead of failing a prompt.
 *
 * `read` is a seam for the failure path only; production passes nothing.
 */
export async function execCpuMsFor(
  read: () => Promise<Record<string, string>> = getAllConfigs
): Promise<number> {
  try {
    const configs = await read();
    return parseExecCpuMs(configs[EXEC_CPU_MS_KEY]);
  } catch {
    return DEFAULT_EXEC_CPU_MS;
  }
}
