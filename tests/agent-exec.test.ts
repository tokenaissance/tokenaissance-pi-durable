// The `exec` tool, its gate, the loaded worker's runner and the egress proxy —
// everything that can be decided without a live Worker Loader.
//
// The one thing these tests cannot prove is the platform's own isolation (that
// `globalOutbound` really is the only outbound, and that the loaded module has
// no bindings). That needs a deploy; see docs/DEPLOY_AGENT.md §3d.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  EGRESS_MAX_RESPONSE_BYTES,
  EGRESS_PROXY_URL,
  handleEgressProxy,
} from '@/core/agent-runtime/egress-proxy';
import { mintEgressToken } from '@/core/agent-runtime/egress-token';
import type { AgentSessionEnv } from '@/core/agent-runtime/env';
import {
  EXEC_EGRESS_SOURCE,
  EXEC_MODULE,
  EXEC_RUNNER_SOURCE,
  openExecWorker,
} from '@/core/agent-runtime/exec-worker';
import {
  createExecTool,
  EXEC_ERROR_MAX_CHARS,
  execToolExtension,
} from '@/core/agent-runtime/tools/exec';
import {
  execConfigEnabled,
  execUserAllowed,
  parseExecAllowlist,
} from '@/modules/agent/domain/exec';

const SECRET = 'test-egress-secret';

/** Evaluate one of the sources the loaded module ships, as the worker does. */
function sourceFunction<F>(source: string, name: string): F {
  return new Function(`${source}\nreturn ${name};`)() as F;
}

const runCode = sourceFunction<
  (code: string, input?: unknown) => Promise<unknown>
>(EXEC_RUNNER_SOURCE, 'execRunCode');
const egressFetchFactory = sourceFunction<
  (
    nativeFetch: typeof fetch,
    config: { endpoint: string; token: string } | null
  ) => typeof fetch
>(EXEC_EGRESS_SOURCE, 'execEgressFetch');

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
  details?: { output?: unknown; truncated?: boolean; chars?: number };
}

interface ToolUnderTest {
  execute(
    args: { code: string; input?: unknown },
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
            run: (input?: unknown) => runCode(body, input),
          }),
        });
      },
    },
  } as unknown as AgentSessionEnv;
  return { env, calls };
}

function toolFor(env: AgentSessionEnv, allowed: () => boolean): ToolUnderTest {
  return createExecTool({ env, allowed }) as unknown as ToolUnderTest;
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
  assert.ok(execToolExtension(env, { env, allowed: () => true }));

  const noLoader = { ...env } as AgentSessionEnv;
  delete (noLoader as { LOADER?: unknown }).LOADER;
  assert.equal(
    execToolExtension(noLoader, { env: noLoader, allowed: () => true }),
    null
  );

  assert.equal(
    execToolExtension(env, { env, allowed: () => false }),
    null,
    'an empty allowlist must not register the tool at all'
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

// ─── The egress wrapper inside the loaded worker ────────────────────────────

test('user fetch goes to the proxy, never straight to the target', async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const nativeFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return Response.json({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: '{"ok":true}',
    });
  }) as unknown as typeof fetch;

  const proxied = egressFetchFactory(nativeFetch, {
    endpoint: EGRESS_PROXY_URL,
    token: 'v1.1.abc',
  });

  const response = await proxied('https://example.com/data?x=1', {
    method: 'POST',
    headers: { 'x-custom': 'yes' },
    body: 'payload',
  });

  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"ok":true}');

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, EGRESS_PROXY_URL);
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(
    (seen[0].init.headers as Record<string, string>)['x-agent-egress'],
    'v1.1.abc'
  );
  const forwarded = JSON.parse(String(seen[0].init.body));
  assert.equal(forwarded.url, 'https://example.com/data?x=1');
  assert.equal(forwarded.method, 'POST');
  assert.equal(forwarded.body, 'payload');
  assert.equal(forwarded.headers['x-custom'], 'yes');
});

test('a blocked URL fails inside the loaded worker', async () => {
  const nativeFetch = (async () =>
    Response.json(
      {
        error: 'blocked',
        reason: 'Refusing to fetch a private address: 169.254.169.254',
      },
      { status: 403 }
    )) as unknown as typeof fetch;

  const proxied = egressFetchFactory(nativeFetch, {
    endpoint: EGRESS_PROXY_URL,
    token: 'v1.1.abc',
  });

  // A refusal is returned, not thrown: an exception inside the loaded worker
  // does not survive the RPC back to the parent, a Response does.
  const refused = await proxied('http://169.254.169.254/latest/meta-data/');
  assert.equal(refused.status, 502);
  assert.match(await refused.text(), /blocked.*169\.254\.169\.254/);
});

test('without the proxy config, fetch fails closed', async () => {
  const proxied = egressFetchFactory(
    (async () => {
      throw new Error('must not be called');
    }) as unknown as typeof fetch,
    null
  );

  await assert.rejects(proxied('https://example.com'), /no network/);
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

test('the loaded module ships the proxy call, not a bare fetch', () => {
  assert.match(EXEC_MODULE, /x-agent-egress/);
  // The endpoint itself comes from CTX, not from a constant in the module.
  assert.match(EXEC_MODULE, /config\.endpoint/);
  // The program is spliced into the module source; a deployed Worker refuses
  // `new Function`/`eval` ("Code generation from strings disallowed").
  assert.match(EXEC_MODULE, /async function __execMain\(input\)/);
  assert.doesNotMatch(EXEC_MODULE, /new AsyncFunction/);
});
