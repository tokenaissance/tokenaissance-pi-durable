import { createFileRoute } from '@tanstack/react-router';

import type { Env } from '@/core/agent-runtime/env';
import type { SandboxProbeResult } from '@/core/agent-runtime/sandbox';
import { getAuth } from '@/core/auth';
import { respData, respErr } from '@/lib/resp';

/**
 * Diagnostic: how long the container path takes for the signed-in user.
 *
 * One `exec` of `sh -c 'echo ok'`, timed inside the Sandbox object and again
 * around the RPC, plus whether the container was already running. Nothing else
 * is touched, so the number is the cost a conversation pays before its first
 * tool call — warm (container up) or cold (it has to start).
 *
 * `stop=1` destroys the container first, so a cold start can be measured
 * without waiting out the inactivity timeout. `file=write|read` exists to check
 * what survives a stop; it writes/reads one fixed marker path.
 *
 * Signed-in owner only: this reaches the same container the agent's tools do,
 * and must not be callable anonymously.
 */
interface SandboxProbeStub {
  probe(
    sessionId: string,
    opts?: { stop?: boolean; file?: 'write' | 'read' }
  ): Promise<SandboxProbeResult>;
  /** Read-only: does not start the container. */
  state(): Promise<{ running: boolean }>;
  syncUp(
    sessionId: string
  ): Promise<{ files: number; bytes: number; skipped: string[] }>;
  syncDown(
    sessionId: string
  ): Promise<{ files: number; bytes: number; skipped: string[] }>;
  workspaceBytes(sessionId: string): Promise<number>;
}

function sandboxFor(sessionId: string): SandboxProbeStub | null {
  const env = (globalThis as { __CF_ENV__?: Env }).__CF_ENV__;
  if (!env?.SANDBOX) return null;
  return env.SANDBOX.getByName(sessionId) as unknown as SandboxProbeStub;
}

async function GET({ request }: { request: Request }) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session?.user) return respErr('Unauthorized');

  const params = new URL(request.url).searchParams;
  // One container per conversation: name it, or use a scratch id for a bare probe.
  const sessionId = params.get('session')?.trim() || 'sandbox-probe';
  const sandbox = sandboxFor(sessionId);
  if (!sandbox) return respErr('Sandbox is not configured');

  const stop = params.get('stop') === '1';
  const requested = params.get('file');
  const file =
    requested === 'write' || requested === 'read' ? requested : undefined;

  try {
    if (params.get('size') === '1') {
      const bytes = await sandbox.workspaceBytes(sessionId);
      return respData({ session: sessionId, bytes });
    }
    const backup = params.get('backup');
    if (backup === 'up' || backup === 'down') {
      // Diagnostic: the backup path, with its own return value, so a silent no-op is
      // visible instead of inferred from a missing file.
      const result =
        backup === 'up'
          ? await sandbox.syncUp(sessionId)
          : await sandbox.syncDown(sessionId);
      return respData({ session: sessionId, backup, ...result });
    }
    if (params.get('status') === '1') {
      // Read-only: after a removal this must say the container is gone, and it
      // must not start one to find out.
      return respData({ session: sessionId, ...(await sandbox.state()) });
    }
    const started = performance.now();
    const probe = await sandbox.probe(sessionId, { stop, file });
    return respData({
      ...probe,
      // Worker route → DO RPC → container, i.e. what a request would feel.
      endToEndMs: performance.now() - started,
      stop,
      file: file ?? null,
      session: sessionId,
    });
  } catch (error) {
    return respErr(error instanceof Error ? error.message : 'Probe failed');
  }
}

export const Route = createFileRoute('/api/agent/sandbox-probe')({
  server: { handlers: { GET } },
});
