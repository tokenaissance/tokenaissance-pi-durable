/**
 * The `exec` gate, resolved where the config table is reachable.
 *
 * Layer: Interface Adapters. The Durable Object cannot read the config table —
 * the config service reaches bindings through the request isolate's
 * `globalThis.__CF_ENV__`, and an object is constructed without going through
 * `src/server.ts`. So the signed-in request decides, once per prompt, and hands
 * the boolean to `submit`; an unreadable config is `false`, never `true`.
 */
import {
  EXEC_ALLOWLIST_KEY,
  EXEC_ENABLED_KEY,
  execUserAllowed,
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
