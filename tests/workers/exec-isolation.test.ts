// The exec boundary, asserted without a Worker Loader.
//
// A real `LOADER` exists only on a deployed Worker, so this test supplies the
// stub and inspects what `openExecWorker` hands the loader: the program's env,
// its outbound gateway and its CPU budget. What it cannot prove here — that the
// runtime really confines the worker — needs a live deploy.
import { describe, expect, it } from 'vitest';

import { assertEgressUrl } from '@/core/agent-runtime/egress';
import {
  DEFAULT_CPU_MS,
  EXEC_COMPATIBILITY_DATE,
  EXEC_WORKER_ID,
  MAX_CPU_MS,
  openExecWorker,
  type ExecEgressExports,
} from '@/core/agent-runtime/exec-worker';

/** The code the loader callback must produce, narrowed for assertions. */
interface ExecCode {
  compatibilityDate: string;
  mainModule: string;
  modules: Record<string, string>;
  env: Record<string, unknown>;
  globalOutbound: unknown;
  limits: { cpuMs: number };
}

interface LoaderCall {
  name: string | null;
  code: ExecCode;
}

/**
 * A deployment whose LOADER records every call.
 *
 * The env deliberately carries the secrets the loaded worker must not see; the
 * point of the test is that `openExecWorker` builds a new env instead of
 * forwarding this one.
 */
function deployment() {
  const calls: LoaderCall[] = [];
  const stubs: Array<{ getEntrypoint: () => unknown }> = [];
  const gateway = {
    fetch: async () => new Response('gateway', { status: 403 }),
  } as unknown as Fetcher;
  const exports: ExecEgressExports = {
    ExecEgressGateway: () => gateway,
  };

  const env = {
    CLOUDFLARE_API_KEY: 'cf-api-key',
    AGENT_SETTLE_SECRET: 'settle-secret',
    SELF: { fetch: async () => new Response('self') },
    SANDBOX: {},
    SESSION: {},
    LOADER: {
      get(name: string | null, loader: () => unknown) {
        const code = loader() as ExecCode;
        calls.push({ name, code });
        const stub = { getEntrypoint: () => ({}) };
        stubs.push(stub);
        return Promise.resolve(stub);
      },
    },
  };

  return { env, calls, stubs, gateway, exports };
}

describe('the exec worker boundary', () => {
  it('loads once per Durable Object instance and reuses the stub', async () => {
    const { env, calls, stubs, exports } = deployment();

    const first = await openExecWorker(
      env,
      exports,
      'conversation-1',
      'return 1;'
    );
    const second = await openExecWorker(
      env,
      exports,
      'conversation-1',
      'return 1;'
    );

    expect(second).toBe(first);
    expect(second).toBe(stubs[0]);
    expect(calls).toHaveLength(1);
    expect(
      (calls[0].name ?? '').startsWith(`${EXEC_WORKER_ID}:conversation-1:`)
    ).toBe(true);
  });

  it('loads a separate worker for each conversation on one instance', async () => {
    const { env, calls, exports } = deployment();

    await openExecWorker(env, exports, 'conversation-a');
    await openExecWorker(env, exports, 'conversation-b');

    expect(calls).toHaveLength(2);
    expect(
      (calls[0].name ?? '').startsWith(`${EXEC_WORKER_ID}:conversation-a:`)
    ).toBe(true);
    expect(
      (calls[1].name ?? '').startsWith(`${EXEC_WORKER_ID}:conversation-b:`)
    ).toBe(true);
  });

  it('loads a different worker when the program changes', async () => {
    const { env, calls, exports } = deployment();

    await openExecWorker(env, exports, 'conversation-1', 'return 1;');
    await openExecWorker(env, exports, 'conversation-1', 'return 2;');

    // The program is part of the module source, so it must be part of the id.
    expect(calls).toHaveLength(2);
    expect(calls[0].name).not.toBe(calls[1].name);
  });

  it('does not share a stub between two Durable Object instances', async () => {
    const one = deployment();
    const two = deployment();

    await openExecWorker(one.env, one.exports, 'conversation-1');
    await openExecWorker(two.env, two.exports, 'conversation-1');

    expect(one.calls).toHaveLength(1);
    expect(two.calls).toHaveLength(1);
  });

  it('gives the loaded worker only the conversation id', async () => {
    const { env, calls, exports } = deployment();
    await openExecWorker(env, exports, 'conversation-2');

    const subEnv = calls[0].code.env;
    expect(Object.keys(subEnv)).toEqual(['CTX']);
    expect(subEnv).not.toBe(env);
    expect(subEnv.CTX).toEqual({ conversationId: 'conversation-2' });
    const serialized = JSON.stringify(subEnv);
    expect(serialized).not.toContain('cf-api-key');
    expect(serialized).not.toContain('settle-secret');
  });

  it('routes every outbound call through the exported gateway', async () => {
    const { env, calls, exports, gateway } = deployment();
    await openExecWorker(env, exports, 'conversation-3');

    // The documented shape: ctx.exports.<Class>({ props }), not a service
    // binding. A binding back to this Worker never delivers the body.
    expect(calls[0].code.globalOutbound).toBe(gateway);
    expect(calls[0].code.globalOutbound).not.toBe(env.SELF);
  });

  it('uses one module, a fixed compatibility date and the program source', async () => {
    const { env, calls, exports } = deployment();
    await openExecWorker(env, exports, 'conversation-4', 'return 40 + 2;');

    expect(calls[0].code.compatibilityDate).toBe(EXEC_COMPATIBILITY_DATE);
    expect(calls[0].code.mainModule).toBe('exec.js');
    const source = calls[0].code.modules['exec.js'];
    expect(source).toContain('async function __execMain(input)');
    expect(source).toContain('return 40 + 2;');
    // No eval and no in-module proxy: the platform owns both.
    expect(source).not.toContain('new AsyncFunction');
    expect(source).not.toContain('x-agent-egress');
  });

  it('defaults the CPU budget to 2000 ms and caps it at 10000 ms', async () => {
    const fallback = deployment();
    await openExecWorker(fallback.env, fallback.exports, 'conversation-5');
    expect(fallback.calls[0].code.limits.cpuMs).toBe(DEFAULT_CPU_MS);

    const lower = deployment();
    await openExecWorker(
      lower.env,
      lower.exports,
      'conversation-6',
      'return 1;',
      500
    );
    expect(lower.calls[0].code.limits.cpuMs).toBe(500);

    const higher = deployment();
    await openExecWorker(
      higher.env,
      higher.exports,
      'conversation-7',
      'return 1;',
      60_000
    );
    expect(higher.calls[0].code.limits.cpuMs).toBe(MAX_CPU_MS);

    const invalid = deployment();
    await openExecWorker(
      invalid.env,
      invalid.exports,
      'conversation-8',
      'return 1;',
      Number.NaN
    );
    expect(invalid.calls[0].code.limits.cpuMs).toBe(DEFAULT_CPU_MS);
  });

  it('refuses to load when the LOADER binding is absent', async () => {
    const { env, exports } = deployment();
    delete (env as Partial<typeof env>).LOADER;

    await expect(
      openExecWorker(env, exports, 'conversation-9')
    ).rejects.toThrow(/LOADER/);
  });
});

describe('the egress policy the gateway applies', () => {
  it('accepts a normal public https URL', () => {
    expect(assertEgressUrl('https://example.com/data').hostname).toBe(
      'example.com'
    );
  });

  it('accepts public addresses just outside the private ranges', () => {
    expect(assertEgressUrl('https://8.8.8.8/').hostname).toBe('8.8.8.8');
    expect(assertEgressUrl('https://172.32.0.1/').hostname).toBe('172.32.0.1');
    expect(assertEgressUrl('https://192.169.0.1/').hostname).toBe(
      '192.169.0.1'
    );
  });

  it('refuses loopback, private, link-local and non-http forms', () => {
    const refused = [
      'http://localhost:8080/',
      'http://127.0.0.1/',
      'http://10.1.2.3/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'file:///etc/passwd',
      'ftp://example.com/',
      'https://user:pass@example.com/',
    ];
    for (const url of refused) {
      expect(() => assertEgressUrl(url), url).toThrow();
    }
  });
});
