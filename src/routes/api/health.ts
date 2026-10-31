import { createFileRoute } from '@tanstack/react-router';

import type { Env } from '@/core/agent-runtime/env';
import { EXPORT_SUMMARY_KEY } from '@/core/agent-runtime/workspace-export';

function workerEnv(): Env | undefined {
  return (globalThis as { __CF_ENV__?: Env }).__CF_ENV__;
}

/**
 * How long one isolate trusts the R2 export summary.
 *
 * The summary is written by every complete workspace export and is a single
 * small object, so this is one `get` per isolate per minute at worst — never a
 * per-conversation read, and not a read per request in the steady state. The
 * per-conversation proof (`workspaces/<name>/exported.json`) stays in the bucket
 * for an operator who has to answer "did *this* conversation export".
 */
const EXPORT_SUMMARY_TTL_MS = 60_000;

let exportSummary: { at: string | null; readAt: number } | undefined;

/**
 * The time of the last complete workspace export, or null when none is known.
 *
 * Never throws: a missing bucket binding, an unreachable R2 or an unreadable
 * object reports "unknown" rather than making liveness fail.
 */
async function lastWorkspaceExport(
  env: Env | undefined
): Promise<string | null> {
  const bucket = env?.BACKUPS;
  if (!bucket) return null;
  const cached = exportSummary;
  if (cached && Date.now() - cached.readAt < EXPORT_SUMMARY_TTL_MS) {
    return cached.at;
  }
  let at: string | null = null;
  try {
    const object = await bucket.get(EXPORT_SUMMARY_KEY);
    if (object) {
      const parsed = JSON.parse(await object.text()) as { at?: unknown };
      if (typeof parsed.at === 'string') at = parsed.at;
    }
  } catch {
    // Liveness is not the place to report an R2 fault.
  }
  exportSummary = { at, readAt: Date.now() };
  return at;
}

/**
 * Liveness for uptime monitors.
 *
 * Reports which bindings the Worker can see, without values and without secrets:
 * enough to tell "deployed but wired wrong" from "down". Always 200 while the
 * Worker runs, so a monitor alerts on the request failing, not on a red herring.
 */
async function GET() {
  const env = workerEnv();
  return Response.json(
    {
      ok: true,
      service: 'tokenaissance-pi-durable',
      // The build this Worker is running; a Durable Object compares it with its own
      // (`/api/agent/version`) — an object outlives a deploy.
      version: env?.CF_VERSION_METADATA?.id ?? 'unknown',
      time: new Date().toISOString(),
      bindings: {
        database: Boolean(env?.DB),
        sessions: Boolean(env?.SESSION),
        sandbox: Boolean(env?.SANDBOX),
        ai: Boolean(env?.AI),
        // Present when the deployment can render pages for `fetch_url`.
        browser: Boolean(env?.BROWSER),
        // Present when a conversation's workspace can be kept across a restart.
        backups: Boolean(env?.BACKUPS),
        // Present when the object can settle token spend through the self
        // binding; without both, prompt reservations still apply.
        settle: Boolean(env?.SELF && env?.AGENT_SETTLE_SECRET),
        // Present when a loaded exec worker has a proxy to reach: the service
        // binding is the path, the secret is what the proxy accepts. Either
        // one missing makes `exec` code-only (blocked network), not open.
        egress: Boolean(env?.EGRESS && env?.AGENT_EGRESS_SECRET),
        // The per-conversation SQLite workspace. Absent means the Computer flag
        // degrades to today's tools instead of throwing (logged once).
        workspace: Boolean(env?.WORKSPACE),
      },
      // The last complete rollback export known to this Worker, from the durable
      // summary key the export pass writes (`workspaces/exported.json`). It is
      // proof the SQLite workspace side of the backup actually ran; a null here
      // with `workspace: true` means no complete export has been recorded.
      workspace_exported_at: await lastWorkspaceExport(env),
      agent: {
        provider: env?.AI_PROVIDER ?? 'rest',
        gateway: Boolean(env?.CLOUDFLARE_GATEWAY_ID),
      },
    },
    { headers: { 'cache-control': 'no-store' } }
  );
}

export const Route = createFileRoute('/api/health')({
  server: { handlers: { GET } },
});
