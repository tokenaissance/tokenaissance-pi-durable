/**
 * The isolated `exec` runtime — one loaded worker per conversation.
 *
 * Layer: Frameworks & Drivers.
 *
 * A run's code executes in a worker of its own, loaded from a static ES module
 * string, with an env built here rather than handed down. That boundary is the
 * whole feature: the parent Durable Object's `env` holds `CLOUDFLARE_API_KEY`,
 * `AGENT_SETTLE_SECRET`, `AGENT_EGRESS_SECRET`, `SELF`, `SESSION`, `SANDBOX` and
 * `LOADER`, and a loaded worker that receives `this.env` can read all of them.
 * The sub-worker below gets exactly one binding, `CTX`, and it carries no
 * secret:
 *
 * - `conversationId` — which conversation the run belongs to.
 * - `egress` — the proxy endpoint plus a token derived from
 *   `AGENT_EGRESS_SECRET` by `egress-token.ts`. The secret itself never crosses.
 *
 * Network: `globalOutbound` is the `EGRESS` service binding (`env.EGRESS ??
 * null`). Unset means no outbound at all, not the runtime's default. The module
 * replaces `fetch` with a function that posts `{url, method, headers, body}` to
 * the proxy; the proxy validates the URL and is the only host the loaded worker
 * can actually reach. A blocked URL is refused there, so it is refused here.
 */
import { EGRESS_PROXY_URL } from './egress-proxy';
import { mintEgressToken } from './egress-token';
import type { AgentSessionEnv } from './env';

/**
 * Stable loader name. The version is part of the contract: the loader caches a
 * compiled worker by ID across redeploys, so a module change that keeps the same
 * ID would keep serving the old program. `v2` carries the program in the module
 * source (v1 evaluated it with `new Function`, which a deployed Worker refuses).
 *
 * The conversation is appended by `execWorkerName()`. The loader caches an
 * isolate by ID and only calls the code callback when it needs a new one, so
 * the same ID must always describe the same `WorkerCode` — and this worker's
 * `env` carries the conversation. A constant ID would hand the second
 * conversation the first one's `CTX`.
 */
export const EXEC_WORKER_ID = 'tokenaissance-exec-v2';

/** Loader ID for one conversation: stable, and distinct per conversation. */
export function execWorkerName(
  conversationId: string,
  codeHash = 'default'
): string {
  return `${EXEC_WORKER_ID}:${conversationId}:${codeHash}`;
}

/**
 * Fixed on purpose. The sub-worker's runtime must not change because the
 * parent's `compatibility_date` moved: a behaviour change in `exec` should be a
 * deliberate edit here, visible in the diff.
 */
export const EXEC_COMPATIBILITY_DATE = '2026-10-01';

/** A short script fits comfortably; a runaway loop must not hold a slot. */
export const DEFAULT_CPU_MS = 2_000;
/** Hard ceiling: callers may lower it, never raise it past this. */
export const MAX_CPU_MS = 10_000;

/** The part of a Worker Loader stub this module needs. */
export interface ExecWorkerStub {
  getEntrypoint(name?: string, options?: unknown): unknown;
}

/** What the loaded worker's `run` executes against. */
export interface ExecEntrypoint {
  run(code: string, input?: unknown): Promise<unknown>;
}

/**
 * The env the loaded worker sees. Plain data: it is transferred with the
 * structured clone algorithm, so a function here would fail the load.
 */
export interface ExecContext {
  readonly conversationId: string;
  /**
   * The proxy endpoint and a per-conversation token. `null` when this
   * deployment has no `EGRESS` binding or no `AGENT_EGRESS_SECRET`: the loaded
   * worker then has no network at all.
   */
  readonly egress: {
    readonly endpoint: string;
    readonly token: string;
  } | null;
}

/**
 * One loaded worker per Durable Object instance.
 *
 * The outer key is the `env` object the runtime hands each instance; the inner
 * map is by conversation, because a single AgentSession object hosts several
 * conversations. A module-level map keyed by the bare conversation id would be
 * wrong across users: pi numbers conversations per user store, so every user
 * has a conversation "1" and "7" (see `addressing.ts`) and user B's worker
 * would get user A's context.
 *
 * A rejected load is deleted, so the next call retries instead of caching a
 * failure for the isolate's lifetime.
 */
const MAX_CACHED_PROGRAMS = 8;

/** Short content hash: the loader needs a different id per program. */
async function codeHash(code: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(code)
  );
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

const execWorkers = new WeakMap<
  AgentSessionEnv,
  Map<string, Promise<ExecWorkerStub>>
>();

/**
 * The loaded worker for `conversationId`, loading it on first use.
 *
 * Safe to call per run: after the first call this returns the cached promise,
 * and the loader is not invoked again. Without the `LOADER` binding it rejects
 * — the `exec` tool is not registered on such a deployment, so this is the
 * second line of defence rather than the first.
 */
export async function openExecWorker(
  env: AgentSessionEnv,
  conversationId: string,
  code: string = 'return input;',
  cpuMs: number = DEFAULT_CPU_MS
): Promise<ExecWorkerStub> {
  const hash = await codeHash(code);
  const key = `${conversationId}:${hash}`;
  let perInstance = execWorkers.get(env);
  if (!perInstance) {
    perInstance = new Map();
    execWorkers.set(env, perInstance);
  }

  const cached = perInstance.get(key);
  if (cached) return cached;

  const loader = env.LOADER;
  if (!loader) {
    return Promise.reject(
      new Error(
        'Worker Loader (LOADER) is not bound on this deployment, so exec is unavailable.'
      )
    );
  }

  const loaded = load(
    loader,
    env,
    conversationId,
    code,
    hash,
    clampCpuMs(cpuMs)
  );
  perInstance.set(key, loaded);
  // The code is part of the id, so a chatty session would otherwise grow the
  // map without bound: keep the last few programs per conversation.
  if (perInstance.size > MAX_CACHED_PROGRAMS) {
    const oldest = perInstance.keys().next().value;
    if (oldest !== undefined) perInstance.delete(oldest);
  }
  loaded.catch(() => {
    if (perInstance.get(key) === loaded) {
      perInstance.delete(key);
    }
  });
  return loaded;
}

/**
 * Run one program in the loaded worker.
 *
 * The loader id includes the program's hash, so two different programs never
 * share a cached isolate (which would hand the second one the first one's
 * module).
 */
export async function runExec(
  env: AgentSessionEnv,
  conversationId: string,
  code: string,
  input?: unknown,
  cpuMs: number = DEFAULT_CPU_MS
): Promise<unknown> {
  const stub = await openExecWorker(env, conversationId, code, cpuMs);
  const entrypoint = stub.getEntrypoint() as {
    run(input?: unknown): Promise<unknown>;
  };
  return entrypoint.run(input);
}

async function load(
  loader: NonNullable<AgentSessionEnv['LOADER']>,
  env: AgentSessionEnv,
  conversationId: string,
  code: string,
  hash: string,
  cpuMs: number
): Promise<ExecWorkerStub> {
  // Minted before the loader callback: `Loader.get()` may call it synchronously,
  // and the token is part of the `WorkerCode` it returns.
  const context = await execContext(env, conversationId);

  const stub = (await loader.get(execWorkerName(conversationId, hash), () =>
    execWorkerCode(code, cpuMs, context, env.EGRESS)
  )) as ExecWorkerStub | undefined;

  if (!stub || typeof stub.getEntrypoint !== 'function') {
    throw new Error(
      'Worker Loader returned no executable stub for exec; refusing to run code.'
    );
  }
  return stub;
}

/**
 * The context for one conversation.
 *
 * Both halves of network access are required: an `EGRESS` binding to reach the
 * proxy, and `AGENT_EGRESS_SECRET` for the proxy to accept the token. Missing
 * either leaves `egress: null`, and the loaded module's `fetch` then throws
 * instead of silently reaching the runtime's default outbound.
 */
async function execContext(
  env: AgentSessionEnv,
  conversationId: string
): Promise<ExecContext> {
  const secret = env.AGENT_EGRESS_SECRET;
  if (!env.EGRESS || !secret) {
    return { conversationId, egress: null };
  }
  return {
    conversationId,
    egress: {
      endpoint: EGRESS_PROXY_URL,
      token: await mintEgressToken(secret, conversationId),
    },
  };
}

function execWorkerCode(
  code: string,
  cpuMs: number,
  context: ExecContext,
  outbound: AgentSessionEnv['EGRESS']
): unknown {
  return {
    compatibilityDate: EXEC_COMPATIBILITY_DATE,
    mainModule: 'exec.js',
    modules: { 'exec.js': execModule(code) },
    // Built from scratch, never `env` itself.
    env: { CTX: context },
    // Unset EGRESS means no outbound at all. Passing `undefined` here would
    // fall back to the runtime's default — the whole internet, unfiltered.
    globalOutbound: outbound ?? null,
    limits: { cpuMs },
  };
}

function clampCpuMs(cpuMs: number): number {
  if (!Number.isFinite(cpuMs) || cpuMs <= 0) return DEFAULT_CPU_MS;
  return Math.max(1, Math.min(Math.floor(cpuMs), MAX_CPU_MS));
}

/**
 * The egress wrapper, as source.
 *
 * A string because it is shipped inside `EXEC_MODULE`; exported so the test can
 * evaluate the exact bytes the loaded worker runs, with a fake `nativeFetch`,
 * and observe that every user `fetch` becomes one POST to the proxy.
 */
export const EXEC_EGRESS_SOURCE = `
function execEgressFetch(nativeFetch, config) {
  var endpoint = config && config.endpoint;
  var token = config && config.token;
  if (!endpoint || !token) {
    return async function noNetwork() {
      throw new Error(
        'exec has no network: the egress proxy is not configured on this deployment'
      );
    };
  }
  return async function egressFetch(input, init) {
    var request = new Request(input, init);
    var headers = {};
    request.headers.forEach(function (value, name) {
      headers[name] = value;
    });
    var body;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      body = await request.text();
    }
    var response = await nativeFetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agent-egress': token
      },
      body: JSON.stringify({
        url: request.url,
        method: request.method,
        headers: headers,
        body: body
      }),
      redirect: 'manual'
    });
    var raw = await response.text();
    var payload = null;
    try {
      payload = JSON.parse(raw);
    } catch (ignored) {
      payload = null;
    }
    if (!response.ok || !payload || typeof payload.status !== 'number') {
      var kind = payload && payload.error;
      var reason = payload && payload.reason;
      // Return the failure instead of throwing it: an exception raised inside
      // the loaded worker does not survive the RPC back to the parent (the call
      // is recorded as "history ends before this call completed"), while a
      // Response is a normal value the program can inspect.
      return new Response(
        'egress refused ' +
          request.url +
          (kind ? ' (' + kind + ')' : '') +
          (reason ? ': ' + reason : ' (HTTP ' + response.status + ')') +
          (raw ? ' body=' + raw.slice(0, 200) : ''),
        { status: 502 }
      );
    }
    return new Response(payload.body == null ? '' : payload.body, {
      status: payload.status,
      headers: payload.headers || {}
    });
  };
}
`;

/**
 * The code runner, as source. Exported for the same reason as the wrapper.
 *
 * `AsyncFunction` is the isolation boundary between the tool's JavaScript and
 * the user's: the body sees `input` and the globals of the loaded worker, and
 * nothing from this module's closure. The value has to cross back to the
 * parent as JSON, so it is normalized here — `undefined` and functions become
 * `null`, and a circular structure throws, which the tool reports as an error.
 */
export const EXEC_RUNNER_SOURCE = `
async function execRunCode(code, input) {
  var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  var fn = new AsyncFunction('input', code);
  var output = await fn(input);
  if (output === undefined) return null;
  var json = JSON.stringify(output);
  if (json === undefined) return null;
  return JSON.parse(json);
}
`;

/**
 * The loaded worker's module for one program.
 *
 * The user's code is spliced into the module **source**, not evaluated at run
 * time: a deployed Worker refuses `new Function`/`eval`
 * (`Code generation from strings disallowed for this context`), and the code is
 * part of `WorkerCode` anyway, so the loader gets a fresh id per program.
 */
export function execModule(code: string): string {
  return `
import { WorkerEntrypoint } from 'cloudflare:workers';
${EXEC_EGRESS_SOURCE}
var nativeFetch = globalThis.fetch.bind(globalThis);
var installed = false;

async function __execMain(input) {
${code}
}

export class ExecWorker extends WorkerEntrypoint {
  async run(input) {
    var ctx = this.env && this.env.CTX;
    if (!ctx || typeof ctx.conversationId !== 'string') {
      throw new Error('unavailable: no exec context is bound');
    }
    if (!installed) {
      globalThis.fetch = execEgressFetch(nativeFetch, ctx.egress);
      installed = true;
    }
    var output = await __execMain(input);
    if (output === undefined) return null;
    var json = JSON.stringify(output);
    if (json === undefined) return null;
    return JSON.parse(json);
  }

  async fetch() {
    return new Response('exec worker: unavailable', { status: 503 });
  }
}

export default ExecWorker;
`;
}

/** Kept for callers that imported the old constant; it has no user code. */
export const EXEC_MODULE = execModule('return input;');
