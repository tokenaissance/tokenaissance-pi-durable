// A Worker with no product surface: it exposes the Sandbox object over HTTP so a script can
// drive a real container (`wrangler dev` + Docker) without a model, an account or credits.
//
// The vitest pool cannot do this — `ctx.container` is null inside it — so the container
// paths are exercised by `pnpm verify:sandbox`, which boots this Worker and asserts the
// results.
import type { SandboxEnv } from '@/core/agent-runtime/env';
import { Sandbox } from '@/core/agent-runtime/sandbox';
import { ContainerExecutionEnv } from '@/core/agent-runtime/sandbox-env';

export { Sandbox };

interface Env extends SandboxEnv {
  SANDBOX: DurableObjectNamespace<Sandbox>;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const session = url.searchParams.get('session') ?? 'verify';
    const sandbox = env.SANDBOX.getByName(session);
    const body =
      request.method === 'POST' ? await request.json().catch(() => ({})) : {};

    try {
      switch (url.pathname) {
        case '/health':
          return json({ ok: true });
        case '/exec': {
          const argv = (body as { argv?: string[] }).argv ?? [
            'sh',
            '-c',
            'true',
          ];
          const result = await sandbox.exec(session, argv);
          return json(result);
        }
        case '/size':
          return json({ bytes: await sandbox.workspaceBytes(session) });
        case '/sync-up':
          return json(await sandbox.syncUp(session));
        case '/sync-down':
          return json(await sandbox.syncDown(session));
        // Start a command and return before it finishes, so a test can ask whether
        // stopping the run actually stops it.
        case '/spawn': {
          const { argv } = body as { argv?: string[] };
          void sandbox
            .exec(session, argv ?? ['sh', '-c', 'true'], { timeoutMs: 120_000 })
            .catch(() => undefined);
          return json({ started: true });
        }
        case '/ps': {
          // Count the processes whose argv carries the marker. `ps` is not in the
          // image (debian-slim: "sh: 1: ps: not found"), so read /proc directly and
          // skip this shell, whose own argv carries the marker.
          const { marker } = body as { marker?: string };
          const script =
            `n=0; for d in /proc/[0-9]*; do ` +
            `[ "$d" = "/proc/$$" ] && continue; ` +
            `c=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null) || continue; ` +
            `case "$c" in *${marker}*) n=$((n+1));; esac; done; echo $n`;
          const result = await sandbox.exec(session, ['sh', '-c', script]);
          return json({ count: Number(String(result.stdout).trim()) });
        }
        case '/abort':
          return json({ killed: await sandbox.killAll(session) });
        // What `read` does to a file: open it as bytes, then scan lines. The judgement
        // about binary content lives in ContainerExecutionEnv, so the check goes
        // through that class rather than through the container directly.
        case '/read-lines': {
          const { path } = body as { path?: string };
          const env = new ContainerExecutionEnv(
            sandbox as unknown as ConstructorParameters<
              typeof ContainerExecutionEnv
            >[0],
            session,
            `sandbox:${session}`
          );
          const opened = await env.openBinaryReader(
            path ?? 'notes/state.txt',
            undefined,
            {} as never
          );
          if (!opened.ok) {
            return json({
              ok: false,
              code: opened.error.code,
              error: opened.error.message,
            });
          }
          const scanned = await opened.value.scanLines(
            { startLine: 0 },
            {} as never
          );
          await opened.value.close({} as never).catch(() => {});
          if (!scanned.ok) {
            return json({
              ok: false,
              code: scanned.error.code,
              error: scanned.error.message,
            });
          }
          return json({ ok: true, newlines: scanned.value.newlines });
        }
        case '/stop': {
          await sandbox.destroy();
          return json({ stopped: true });
        }
        default:
          return json({ error: 'not found' }, 404);
      }
    } catch (error) {
      return json(
        { error: error instanceof Error ? error.message : String(error) },
        500
      );
    }
  },
};
