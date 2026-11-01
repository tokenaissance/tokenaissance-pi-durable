// The `exec` tool, its gate, the loaded worker's runner and the egress proxy —
// everything that can be decided without a live Worker Loader.
//
// The one thing these tests cannot prove is the platform's own isolation (that
// `globalOutbound` really is the only outbound, and that the loaded module has
// no bindings). That needs a deploy; see docs/DEPLOY_AGENT.md §3d.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execCpuMsFor } from '@/server/agent/exec-gate';

import {
  EGRESS_MAX_RESPONSE_BYTES,
  EGRESS_PROXY_URL,
  handleEgressProxy,
} from '@/core/agent-runtime/egress-proxy';
import { mintEgressToken } from '@/core/agent-runtime/egress-token';
import type { AgentSessionEnv } from '@/core/agent-runtime/env';
import {
  DEFAULT_CPU_MS,
  EXEC_MAX_SUBREQUESTS,
  execModule,
  MAX_CPU_MS,
  openExecWorker,
  type ExecEgressExports,
} from '@/core/agent-runtime/exec-worker';
import {
  createExecTool,
  EXEC_ERROR_MAX_CHARS,
  execToolExtension,
} from '@/core/agent-runtime/tools/exec';
import {
  DEFAULT_EXEC_CPU_MS,
  EXEC_CPU_MS_KEY,
  execConfigEnabled,
  execUserAllowed,
  parseExecAllowlist,
  parseExecCpuMs,
} from '@/modules/agent/domain/exec';
import { getSettings } from '@/modules/config/settings';

const SECRET = 'test-egress-secret';

/** Run a program the way the loaded worker does: the body is module source. */
async function runCode(
  code: string,
  input?: unknown,
  wallClockMs?: number
): Promise<unknown> {
  const source = execModule(code, wallClockMs);
  const marker = 'async function __execMain(input) {';
  const from = source.indexOf(marker) + marker.length;
  const to = source.lastIndexOf('\n}\n\nexport class ExecWorker');
  const body = source.slice(from, to);
  const fn = new Function(
    'input',
    `"use strict"; return (async () => {${body}})();`
  ) as (input?: unknown) => Promise<unknown>;
  const output = await fn(input);
  const json = JSON.stringify(output);
  return json === undefined ? null : JSON.parse(json);
}

/** The exports a real object passes as `ctx.exports`. */
function fakeExports(): ExecEgressExports {
  return {
    ExecEgressGateway: () =>
      ({ fetch: async () => new Response('') }) as unknown as Fetcher,
  };
}

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
  details?: { output?: unknown; truncated?: boolean; chars?: number };
}

interface ToolUnderTest {
  execute(
    args: { code: string; input?: unknown; cpuMs?: number },
    api: { conversationId: string },
    context: unknown
  ): Promise<ToolResult>;
}

/** A deployment whose LOADER hands back an entrypoint that runs the real source. */
function deployment() {
  const calls: Array<{ name: string | null; code: unknown }> = [];
  const env = {
    AGENT_EGRESS_SECRET: SECRET,
    EGRESS: { fetch: async () => new Response('') },
    LOADER: {
      get(name: string | null, loader: () => unknown) {
        const workerCode = loader() as { modules: Record<string, string> };
        calls.push({ name, code: workerCode });
        // The program now lives in the module source (a deployed Worker refuses
        // `new Function`), so the fake entrypoint evaluates the spliced body.
        const source = workerCode.modules['exec.js'];
        const marker = 'async function __execMain(input) {';
        const from = source.indexOf(marker) + marker.length;
        const to = source.lastIndexOf('\n}\n\nexport class ExecWorker');
        const body = source.slice(from, to);
        return Promise.resolve({
          getEntrypoint: () => ({
            fetch: async (request: Request) => {
              const payload = (await request.json()) as { input?: unknown };
              return Response.json({
                output: await runCode(body, payload.input),
              });
            },
          }),
        });
      },
    },
  } as unknown as AgentSessionEnv;
  return { env, calls };
}

function toolFor(
  env: AgentSessionEnv,
  allowed: () => boolean,
  defaultCpuMs?: number
): ToolUnderTest {
  return createExecTool({
    env,
    exports: fakeExports(),
    allowed,
    defaultCpuMs,
  }) as unknown as ToolUnderTest;
}

// ─── The gate ────────────────────────────────────────────────────────────────

test('exec is off unless the switch is explicitly on and the user is listed', () => {
  const user = { userId: 'user-1', email: 'Person@Example.com' };

  assert.equal(execConfigEnabled(undefined), false);
  assert.equal(execConfigEnabled(''), false);
  assert.equal(execConfigEnabled('false'), false);
  assert.equal(execConfigEnabled('0'), false);
  assert.equal(execConfigEnabled('true'), true);
  assert.equal(execConfigEnabled('ON'), true);

  // The switch alone opens nothing; the allowlist alone opens nothing.
  assert.equal(
    execUserAllowed(
      { agent_exec_enabled: 'true', agent_exec_allowlist: '' },
      user
    ),
    false
  );
  assert.equal(
    execUserAllowed(
      { agent_exec_enabled: '', agent_exec_allowlist: 'user-1' },
      user
    ),
    false
  );

  // Either identifier works, and case does not matter.
  assert.equal(
    execUserAllowed(
      {
        agent_exec_enabled: 'true',
        agent_exec_allowlist: 'person@example.com',
      },
      user
    ),
    true
  );
  assert.equal(
    execUserAllowed(
      { agent_exec_enabled: 'true', agent_exec_allowlist: 'other, USER-1' },
      user
    ),
    true
  );
  assert.deepEqual(parseExecAllowlist(' a@b.com , user-2 ,,'), [
    'a@b.com',
    'user-2',
  ]);
});

test('the extension is not built without LOADER or without the gate', () => {
  const { env } = deployment();
  assert.ok(
    execToolExtension(env, { env, exports: fakeExports(), allowed: () => true })
  );

  const noLoader = { ...env } as AgentSessionEnv;
  delete (noLoader as { LOADER?: unknown }).LOADER;
  assert.equal(
    execToolExtension(noLoader, {
      env: noLoader,
      exports: fakeExports(),
      allowed: () => true,
    }),
    null
  );

  assert.equal(
    execToolExtension(env, {
      env,
      exports: fakeExports(),
      allowed: () => false,
    }),
    null,
    'an empty allowlist must not register the tool at all'
  );
});

// ─── The deployment default ──────────────────────────────────────────────────

test('the default budget is a Code Execution setting, clamped like a budget', () => {
  const row = getSettings().find((setting) => setting.name === EXEC_CPU_MS_KEY);
  assert.ok(row, `${EXEC_CPU_MS_KEY} must be in the settings schema`);
  assert.equal(row.group, 'agent_exec');
  assert.equal(row.tab, 'user');
  assert.equal(row.type, 'number');
  assert.equal(row.defaultValue, String(DEFAULT_EXEC_CPU_MS));

  // Accepted: a number the admin typed, and one the config table returns.
  assert.equal(parseExecCpuMs('5000'), 5_000);
  assert.equal(parseExecCpuMs(' 7500 '), 7_500);
  assert.equal(parseExecCpuMs(6_000), 6_000);
  // Missing, empty or nonsensical is the built-in default, not an error.
  assert.equal(parseExecCpuMs('0'), DEFAULT_EXEC_CPU_MS);
  assert.equal(parseExecCpuMs('-1'), DEFAULT_EXEC_CPU_MS);
  assert.equal(parseExecCpuMs(''), DEFAULT_EXEC_CPU_MS);
  assert.equal(parseExecCpuMs('abc'), DEFAULT_EXEC_CPU_MS);
  assert.equal(parseExecCpuMs(undefined), DEFAULT_EXEC_CPU_MS);
  // Past the ceiling is clamped; below the floor is raised.
  assert.equal(parseExecCpuMs('99999'), MAX_CPU_MS);
  assert.equal(parseExecCpuMs('0.5'), 1);
});

test('the resolver reads the setting, and a config failure is 2000', async () => {
  assert.equal(
    await execCpuMsFor(async () => ({ [EXEC_CPU_MS_KEY]: '6000' })),
    6_000
  );
  assert.equal(
    await execCpuMsFor(async () => ({ [EXEC_CPU_MS_KEY]: '99999' })),
    MAX_CPU_MS
  );
  assert.equal(
    await execCpuMsFor(async () => ({ [EXEC_CPU_MS_KEY]: '0' })),
    DEFAULT_EXEC_CPU_MS
  );
  // The read itself failing must not throw: the prompt still runs, at 2000.
  assert.equal(
    await execCpuMsFor(async () => {
      throw new Error('config table unreachable');
    }),
    DEFAULT_EXEC_CPU_MS
  );
});

// ─── The loaded worker's runner ──────────────────────────────────────────────

test('the runner executes code and returns a JSON value', async () => {
  assert.equal(await runCode('return 1 + 1'), 2);
  assert.equal(await runCode('return input.name', { name: 'ada' }), 'ada');
  assert.deepEqual(await runCode('return [1, 2, 3]'), [1, 2, 3]);
  // undefined has no JSON form; the tool result still has to be JSON.
  assert.equal(await runCode('return undefined'), null);
  assert.equal(await runCode('return (() => 1)'), null);

  // Top-level await is part of the promise, not a syntax error.
  assert.equal(await runCode('return await Promise.resolve(7)'), 7);
});

test('the runner lets a throw escape, so the tool can report it', async () => {
  await assert.rejects(runCode('throw new Error("boom")'), /boom/);
  // A circular value cannot cross the boundary as JSON.
  await assert.rejects(runCode('const a = {}; a.self = a; return a'));
});

test('a program that only waits still ends at the wall-clock deadline', async () => {
  // cpuMs cannot end this one: awaiting costs no CPU. The deadline must.
  await assert.rejects(
    runCode('await new Promise(function () {}); return 1;', undefined, 25),
    /wall-clock deadline exceeded \(25 ms\)/
  );
});

// ─── The tool ────────────────────────────────────────────────────────────────

test('exec returns { output } for a returned value', async () => {
  const { env } = deployment();
  const result = await toolFor(env, () => true).execute(
    { code: 'return 1 + 1' },
    { conversationId: '1' },
    {}
  );

  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0].text!), { output: 2 });
  assert.equal(result.details?.output, 2);
});

test('exec passes input through and reports a throw as isError', async () => {
  const { env } = deployment();
  const tool = toolFor(env, () => true);

  const ok = await tool.execute(
    { code: 'return input.n * 2', input: { n: 21 } },
    { conversationId: '2' },
    {}
  );
  assert.equal(JSON.parse(ok.content[0].text!).output, 42);

  const failed = await tool.execute(
    { code: 'throw new Error("kaboom ".repeat(1000))' },
    { conversationId: '2' },
    {}
  );
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text!, /kaboom/);
  assert.ok(failed.content[0].text!.length <= EXEC_ERROR_MAX_CHARS + 1);
});

test('exec refuses when the gate is closed', async () => {
  const { env, calls } = deployment();
  const result = await toolFor(env, () => false).execute(
    { code: 'return 1 + 1' },
    { conversationId: '3' },
    {}
  );

  assert.equal(result.isError, true);
  assert.match(result.content[0].text!, /not enabled/);
  // It must not even load a worker for a refused call.
  assert.equal(calls.length, 0);
});

test('exec refuses without LOADER instead of pretending to run', async () => {
  const { env } = deployment();
  const noLoader = { ...env } as AgentSessionEnv;
  delete (noLoader as { LOADER?: unknown }).LOADER;

  const result = await toolFor(noLoader, () => true).execute(
    { code: 'return 1' },
    { conversationId: '4' },
    {}
  );
  assert.equal(result.isError, true);
  assert.match(result.content[0].text!, /LOADER/);
});

test('a different cpuMs loads a different worker, and the same cpuMs reuses it', async () => {
  const { env, calls } = deployment();
  const exports = fakeExports();

  await openExecWorker(env, exports, 'conversation-cpu', 'return 1;', 500);
  await openExecWorker(env, exports, 'conversation-cpu', 'return 1;', 2_000);
  await openExecWorker(env, exports, 'conversation-cpu', 'return 1;', 500);

  // Two loads: the third call reuses the 500 ms worker, the second did not.
  assert.equal(calls.length, 2);
  assert.match(calls[0].name ?? '', /:500$/);
  assert.match(calls[1].name ?? '', /:2000$/);
  assert.notEqual(calls[0].name, calls[1].name);

  // The budget is baked into the compiled worker, not only into its id.
  const limits = (call: { code: unknown }) =>
    (call.code as { limits: { cpuMs: number; subRequests: number } }).limits;
  assert.equal(limits(calls[0]).cpuMs, 500);
  assert.equal(limits(calls[1]).cpuMs, 2_000);
  // `subRequests` is a member of the loader's `limits` (`workerdResourceLimits`),
  // so the cap is a real limit on the loaded worker rather than a wish.
  assert.equal(limits(calls[0]).subRequests, EXEC_MAX_SUBREQUESTS);
});

/** The `limits` the loader compiles into the worker for one recorded call. */
function compiledLimits(call: { code: unknown }): {
  cpuMs: number;
  subRequests: number;
} {
  return (call.code as { limits: { cpuMs: number; subRequests: number } })
    .limits;
}

test('the tool carries cpuMs into the loaded worker, clamped at the ceiling', async () => {
  const { env, calls } = deployment();
  const tool = toolFor(env, () => true);
  const run = (code: string, cpuMs?: number) =>
    tool.execute(
      cpuMs === undefined ? { code } : { code, cpuMs },
      { conversationId: 'conversation-tool-cpu' },
      {}
    );

  // Absent keeps today's default, not the ceiling: `MAX_CPU_MS` used to be unreachable
  // from the model path because the tool never passed a budget at all.
  const fallback = await run('return 1;');
  assert.deepEqual(JSON.parse(fallback.content[0].text!), { output: 1 });
  assert.match(calls[0].name ?? '', new RegExp(`:${DEFAULT_CPU_MS}$`));
  assert.equal(compiledLimits(calls[0]).cpuMs, DEFAULT_CPU_MS);

  // A requested budget reaches both the loader id and the compiled limit.
  await run('return 1;', 6_000);
  assert.match(calls[1].name ?? '', /:6000$/);
  assert.equal(compiledLimits(calls[1]).cpuMs, 6_000);

  // Past the ceiling is clamped down, not rejected: the call still returns its value.
  const clamped = await run('return 1;', 99_999);
  assert.deepEqual(JSON.parse(clamped.content[0].text!), { output: 1 });
  assert.match(calls[2].name ?? '', new RegExp(`:${MAX_CPU_MS}$`));
  assert.equal(compiledLimits(calls[2]).cpuMs, MAX_CPU_MS);

  // The two budgets compiled two workers and neither was reused for the other; asking
  // for 6000 again finds the worker that was built for it.
  assert.notEqual(calls[1].name, calls[2].name);
  await run('return 1;', 6_000);
  assert.equal(calls.length, 3);
});

test('an absent model cpuMs takes the host default, and an explicit one wins', async () => {
  const { env, calls } = deployment();
  // The deployment set `agent_exec_cpu_ms = 6000`: "no cpuMs" means 6000 here.
  const tool = toolFor(env, () => true, 6_000);
  const run = (code: string, cpuMs?: number) =>
    tool.execute(
      cpuMs === undefined ? { code } : { code, cpuMs },
      { conversationId: 'conversation-host-default' },
      {}
    );

  const fallback = await run('return 1;');
  assert.deepEqual(JSON.parse(fallback.content[0].text!), { output: 1 });
  assert.match(calls[0].name ?? '', /:6000$/);
  assert.equal(compiledLimits(calls[0]).cpuMs, 6_000);

  // The model's own request still wins over the deployment default.
  await run('return 1;', 3_000);
  assert.match(calls[1].name ?? '', /:3000$/);
  assert.equal(compiledLimits(calls[1]).cpuMs, 3_000);

  // And is still clamped at the ceiling rather than replaced by the host default.
  await run('return 1;', 99_999);
  assert.match(calls[2].name ?? '', new RegExp(`:${MAX_CPU_MS}$`));
  assert.equal(compiledLimits(calls[2]).cpuMs, MAX_CPU_MS);
});

// ─── The egress proxy ────────────────────────────────────────────────────────

function proxyRequest(body: unknown, token = SECRET) {
  return new Request('https://worker.test/api/agent/egress', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agent-egress': token },
    body: JSON.stringify(body),
  });
}

/** A fetch stub that records the target and answers with `response`. */
function stubFetch(response: Response) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetchStub = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return response;
  }) as unknown as typeof fetch;
  return { seen, fetchStub };
}

test('the proxy answers 503 when the secret is not configured', async () => {
  const response = await handleEgressProxy(
    proxyRequest({ url: 'https://example.com' }),
    {}
  );
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.error, 'unavailable');
});

test('the proxy refuses a wrong or missing header', async () => {
  for (const token of ['', 'nope', 'v1.1.deadbeef']) {
    const response = await handleEgressProxy(
      proxyRequest({ url: 'https://example.com' }, token),
      { secret: SECRET, fetch: stubFetch(new Response('')).fetchStub }
    );
    assert.equal(response.status, 403, `token ${JSON.stringify(token)}`);
  }
});

test('the proxy 403s private and loopback targets without fetching them', async () => {
  for (const url of [
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost:8080/',
    'http://127.0.0.1/',
    'http://[::1]/',
    'https://user:pass@example.com/',
  ]) {
    const { seen, fetchStub } = stubFetch(new Response('must not be read'));
    const response = await handleEgressProxy(proxyRequest({ url }), {
      secret: SECRET,
      fetch: fetchStub,
    });

    assert.equal(response.status, 403, url);
    const body = await response.json();
    assert.equal(body.error, 'blocked');
    assert.equal(typeof body.reason, 'string');
    assert.equal(seen.length, 0, `${url} must not reach the network`);
  }
});

test('the proxy fetches a public URL with redirect:manual and returns the body', async () => {
  const { seen, fetchStub } = stubFetch(
    new Response('hello', {
      status: 200,
      headers: { 'content-type': 'text/plain', 'content-length': '5' },
    })
  );

  const response = await handleEgressProxy(
    proxyRequest({
      url: 'https://example.com/greet',
      method: 'GET',
      headers: { accept: 'text/plain', cookie: 'session=nope' },
    }),
    { secret: SECRET, fetch: fetchStub }
  );

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, 200);
  assert.equal(body.body, 'hello');
  // The target's body length describes the body, not this JSON envelope.
  assert.equal(body.headers['content-length'], undefined);
  assert.equal(body.headers['content-type'], 'text/plain');

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://example.com/greet');
  assert.equal(seen[0].init.redirect, 'manual');
  // An ambient credential of the Worker's request is never forwarded.
  assert.equal(new Headers(seen[0].init.headers).get('cookie'), null);
  assert.equal(new Headers(seen[0].init.headers).get('accept'), 'text/plain');
});

test('a redirect to a blocked host is refused, not followed', async () => {
  const { fetchStub } = stubFetch(
    new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1/admin' },
    })
  );

  const response = await handleEgressProxy(
    proxyRequest({ url: 'https://example.com/start' }),
    { secret: SECRET, fetch: fetchStub }
  );

  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, 'blocked');
});

test('a derived conversation token is accepted', async () => {
  const { fetchStub } = stubFetch(new Response('ok', { status: 200 }));
  const token = await mintEgressToken(SECRET, '42');

  const response = await handleEgressProxy(
    proxyRequest({ url: 'https://example.com' }, token),
    { secret: SECRET, fetch: fetchStub }
  );

  assert.equal(response.status, 200);
});

test('the proxy caps a response body at 1 MiB', async () => {
  const big = 'x'.repeat(EGRESS_MAX_RESPONSE_BYTES + 1024);
  const { fetchStub } = stubFetch(new Response(big, { status: 200 }));

  const response = await handleEgressProxy(
    proxyRequest({ url: 'https://example.com/big' }),
    { secret: SECRET, fetch: fetchStub }
  );

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.truncated, true);
  assert.equal(body.body.length, EGRESS_MAX_RESPONSE_BYTES);
});

test('a failed fetch is logged as such and answered 502', async () => {
  const fetchStub = (async () => {
    throw new Error('network unreachable');
  }) as unknown as typeof fetch;

  const response = await handleEgressProxy(
    proxyRequest({ url: 'https://example.com/down' }),
    { secret: SECRET, fetch: fetchStub }
  );

  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error, 'fetch_failed');
  assert.match(body.reason, /network unreachable/);
});

test('the loaded module carries the program and no proxy of its own', () => {
  const source = execModule('return 1;');
  // The program is spliced into the module source; a deployed Worker refuses
  // `new Function`/`eval` ("Code generation from strings disallowed").
  assert.match(source, /async function __execMain\(input\)/);
  assert.doesNotMatch(source, /new AsyncFunction/);
  // Network is the platform's `globalOutbound`, not a wrapper in the module.
  assert.doesNotMatch(source, /x-agent-egress/);
  assert.doesNotMatch(source, /globalThis\.fetch =/);
});
