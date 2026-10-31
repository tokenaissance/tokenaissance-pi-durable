// The exec boundary, asserted without a Worker Loader.
//
// A real `LOADER` exists only on a deployed Worker, so this test supplies the
// stub and inspects what `openExecWorker` hands the loader: the sub-worker's
// env, its outbound and its CPU budget. What it cannot prove here — that the
// runtime really enforces that isolation — needs a live deploy (see the PR).
import { describe, expect, it } from 'vitest';

import { assertEgressUrl } from '@/core/agent-runtime/egress';
import { EGRESS_PROXY_URL } from '@/core/agent-runtime/egress-proxy';
import {
  DEFAULT_CPU_MS,
  EXEC_COMPATIBILITY_DATE,
  EXEC_WORKER_ID,
  MAX_CPU_MS,
  openExecWorker,
  type ExecContext,
} from '@/core/agent-runtime/exec-worker';

/** The config shape the loader callback must produce, narrowed for assertions. */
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
  const egress = {
    fetch: async () => new Response('egress', { status: 403 }),
  };

  const env = {
    CLOUDFLARE_API_KEY: 'cf-api-key',
    AGENT_SETTLE_SECRET: 'settle-secret',
    AGENT_EGRESS_SECRET: 'egress-secret',
    SELF: { fetch: async () => new Response('self') },
    SANDBOX: {},
    SESSION: {},
    EGRESS: egress,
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

  return { env, calls, stubs, egress };
}

describe('the exec worker boundary', () => {
  it('loads once per Durable Object instance and reuses the stub', async () => {
    const { env, calls, stubs } = deployment();

    const first = await openExecWorker(env, 'conversation-1');
    const second = await openExecWorker(env, 'conversation-1');

    expect(second).toBe(first);
    expect(second).toBe(stubs[0]);
    expect(calls).toHaveLength(1);
    expect(stubs).toHaveLength(1);
    expect(
      (calls[0].name ?? '').startsWith(`${EXEC_WORKER_ID}:conversation-1:`)
    ).toBe(true);
  });

  it('loads a separate worker for each conversation on one instance', async () => {
    const { env, calls } = deployment();

    await openExecWorker(env, 'conversation-a');
    await openExecWorker(env, 'conversation-b');

    // The loader caches by ID: a constant ID would make conversation-b reuse
    // conversation-a's env (and therefore its CTX).
    expect(calls).toHaveLength(2);
    expect(
      (calls[0].name ?? '').startsWith(`${EXEC_WORKER_ID}:conversation-a:`)
    ).toBe(true);
    expect(
      (calls[1].name ?? '').startsWith(`${EXEC_WORKER_ID}:conversation-b:`)
    ).toBe(true);
  });

  it('does not share a stub between two Durable Object instances', async () => {
    const one = deployment();
    const two = deployment();

    await openExecWorker(one.env, 'conversation-1');
    await openExecWorker(two.env, 'conversation-1');

    // Same conversation id, different objects: pi numbers conversations per
    // user store, so a cache keyed by the id alone would cross users.
    expect(one.calls).toHaveLength(1);
    expect(two.calls).toHaveLength(1);
  });

  it('gives the loaded worker only a per-conversation CTX, with no secret', async () => {
    const { env, calls } = deployment();
    await openExecWorker(env, 'conversation-2');

    const code = calls[0].code;
    const subEnv = code.env;

    expect(Object.keys(subEnv)).toEqual(['CTX']);
    expect(subEnv).not.toBe(env);

    for (const name of [
      'CLOUDFLARE_API_KEY',
      'AGENT_SETTLE_SECRET',
      'AGENT_EGRESS_SECRET',
      'SELF',
      'SANDBOX',
      'SESSION',
      'LOADER',
      'EGRESS',
      'BROWSER',
    ]) {
      expect(name in subEnv).toBe(false);
    }

    // A live `LOADER.get()` transfers `env` with structured clone. If this
    // throws, the whole binding is unusable on a real deployment.
    expect(() => structuredClone(subEnv)).not.toThrow();

    const ctx = subEnv.CTX as ExecContext;
    expect(ctx.conversationId).toBe('conversation-2');

    // The egress credential is derived, not the deployment secret: user code
    // runs in this worker, so a secret it can read is a secret it can ship.
    expect(ctx.egress?.endpoint).toBe(EGRESS_PROXY_URL);
    expect(ctx.egress?.token).toMatch(/^v1\./);
    expect(ctx.egress?.token).not.toBe('egress-secret');
    expect(JSON.stringify(subEnv)).not.toContain('egress-secret');
    expect(JSON.stringify(subEnv)).not.toContain('settle-secret');
    expect(JSON.stringify(subEnv)).not.toContain('cf-api-key');

    // The code itself must not name a secret either — a loaded module that
    // reads `env.CLOUDFLARE_API_KEY` would be the same leak by another route.
    expect(code.modules['exec.js']).not.toMatch(
      /CLOUDFLARE_API_KEY|AGENT_SETTLE_SECRET|AGENT_EGRESS_SECRET/
    );
    // And its only network call is the proxy, authenticated with that token.
    // The endpoint travels in CTX, so the module must read it from there.
    expect(code.modules['exec.js']).toMatch(/x-agent-egress/);
    expect(code.modules['exec.js']).toMatch(/config\.endpoint/);
  });

  it('uses one static module, a fixed compatibility date and the EGRESS outbound', async () => {
    const { env, calls, egress } = deployment();
    await openExecWorker(env, 'conversation-3');

    const code = calls[0].code;
    expect(code.mainModule).toBe('exec.js');
    expect(Object.keys(code.modules)).toEqual(['exec.js']);
    expect(typeof code.modules['exec.js']).toBe('string');
    expect(code.compatibilityDate).toBe(EXEC_COMPATIBILITY_DATE);
    expect(code.globalOutbound).toBe(egress);
  });

  it('defaults the CPU budget to 2000 ms and caps it at 10000 ms', async () => {
    const fallback = deployment();
    await openExecWorker(fallback.env, 'conversation-4');
    expect(fallback.calls[0].code.limits.cpuMs).toBe(DEFAULT_CPU_MS);

    const lower = deployment();
    await openExecWorker(lower.env, 'conversation-5', 'return 1;', 500);
    expect(lower.calls[0].code.limits.cpuMs).toBe(500);

    const higher = deployment();
    await openExecWorker(higher.env, 'conversation-6', 'return 1;', 60_000);
    expect(higher.calls[0].code.limits.cpuMs).toBe(MAX_CPU_MS);

    const invalid = deployment();
    await openExecWorker(
      invalid.env,
      'conversation-7',
      'return 1;',
      Number.NaN
    );
    expect(invalid.calls[0].code.limits.cpuMs).toBe(DEFAULT_CPU_MS);
  });

  it('still refuses without a bound egress', async () => {
    const { env, calls } = deployment();
    delete (env as Partial<typeof env>).EGRESS;
    await openExecWorker(env, 'conversation-8');

    // No EGRESS binding means no internet, never the runtime's default.
    expect(calls[0].code.globalOutbound).toBeNull();
    // And no token is minted for a proxy the worker cannot reach.
    expect((calls[0].code.env.CTX as ExecContext).egress).toBeNull();
  });

  it('gives the loaded worker no network when the egress secret is missing', async () => {
    const { env, calls } = deployment();
    delete (env as Partial<typeof env>).AGENT_EGRESS_SECRET;
    await openExecWorker(env, 'conversation-10');

    // The binding alone is not enough: without the secret the proxy would
    // answer 503, so the worker is told it has no network at all.
    expect(calls[0].code.globalOutbound).toBeTruthy();
    expect((calls[0].code.env.CTX as ExecContext).egress).toBeNull();
  });

  it('refuses to load when the LOADER binding is absent', async () => {
    await expect(openExecWorker({}, 'conversation-9')).rejects.toThrow(
      /LOADER/
    );
  });
});

describe('the egress policy', () => {
  it('accepts a normal public https URL', () => {
    const url = assertEgressUrl('https://example.com/docs?page=2');
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('example.com');
  });

  it('accepts public addresses just outside the private ranges', () => {
    for (const good of [
      'http://93.184.216.34/',
      'http://172.32.0.1/',
      'http://[2606:4700:4700::1111]/',
      'https://example.com:8443/x',
    ]) {
      expect(assertEgressUrl(good).hostname, good).toBeTruthy();
    }
  });

  it('refuses loopback, private, link-local and non-http forms', () => {
    const blocked = [
      'ftp://example.com/x',
      'file:///etc/passwd',
      'not a url',
      'http://localhost:8787/',
      'http://localhost./',
      'http://api.localhost/',
      'http://127.0.0.1:3000/',
      'http://127.1/', // short form, canonicalised to 127.0.0.1
      'http://0x7f.0.0.1/', // hex
      'http://0177.0.0.1/', // octal
      'http://2130706433/', // decimal
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://172.31.255.255/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:10.0.0.1]/',
      'http://[fc00::1]/',
      'http://[fd12::1]/',
      'http://[fe80::1]/',
      'http://[febf::1]/',
      'https://user:pass@example.com/',
      'https://user@example.com/',
    ];

    for (const bad of blocked) {
      expect(() => assertEgressUrl(bad), bad).toThrow(
        /URL|http|private|Not a URL/i
      );
    }
  });
});
