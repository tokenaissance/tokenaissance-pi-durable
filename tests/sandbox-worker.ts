// A Worker with no product surface: it exposes the Sandbox object over HTTP so a script can
// drive a real container (`wrangler dev` + Docker) without a model, an account or credits.
//
// The vitest pool cannot do this — `ctx.container` is null inside it — so the container
// paths are exercised by `pnpm verify:sandbox`, which boots this Worker and asserts the
// results.
import type { SandboxEnv } from '@/core/agent-runtime/env';
import { Sandbox } from '@/core/agent-runtime/sandbox';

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
