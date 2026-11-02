import { createFileRoute } from '@tanstack/react-router';

import type { Env } from '@/core/agent-runtime/env';

function workerEnv(): Env | undefined {
  return (globalThis as { __CF_ENV__?: Env }).__CF_ENV__;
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
        // The `exec` tool's real precondition: without `LOADER` it is never
        // registered, however the gate is configured. `egress` alone can be
        // green while exec cannot run — production was exactly that.
        loader: Boolean(env?.LOADER),
      },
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
