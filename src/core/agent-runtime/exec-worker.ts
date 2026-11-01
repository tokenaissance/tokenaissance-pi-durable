/**
 * The isolated `exec` runtime — one loaded worker per program.
 *
 * Layer: Frameworks & Drivers.
 *
 * A run's code executes in a worker of its own, loaded from a module built
 * here, with an env built here rather than handed down. That boundary is the
 * whole feature: the parent Durable Object's `env` holds `CLOUDFLARE_API_KEY`,
 * `AGENT_SETTLE_SECRET`, `SELF`, `SESSION`, `SANDBOX` and `LOADER`, and a
 * loaded worker that receives `this.env` can read all of them. The sub-worker
 * gets exactly one value, `CTX.conversationId`, and it carries no secret.
 *
 * Network is the documented shape: `globalOutbound` is
 * `ctx.exports.ExecEgressGateway({ props })` — a `WorkerEntrypoint` exported by
 * this Worker, so every `fetch()`/`connect()` the program makes arrives at that
 * gateway with its original URL. A service binding to this same Worker does not
 * work here (the response body never reaches the loaded worker while the parent
 * object awaits its RPC), and a `null` gateway would mean no network at all.
 *
 * The program is spliced into the module **source**, because a deployed Worker
 * refuses `new Function` ("Code generation from strings disallowed for this
 * context"). That is also why the loader id carries a hash of the program and the
 * run's CPU budget: the loader caches a compiled worker by id, across redeploys,
 * and `cpuMs` is baked into that worker's `limits`.
 */
import {
  clampExecCpuMs,
  DEFAULT_EXEC_CPU_MS,
  MAX_EXEC_CPU_MS,
} from '@/modules/agent/domain/exec';

import type { AgentSessionEnv } from './env';

/**
 * Stable loader name. The version is part of the contract: the loader caches a
 * compiled worker by ID across redeploys, so a module change that keeps the
 * same ID would keep serving the old program. `v2` carries the program in the
 * module source (v1 evaluated it with `new Function`).
 */
export const EXEC_WORKER_ID = 'tokenaissance-exec-v2';

/**
 * Fixed on purpose. The sub-worker's runtime must not change because the
 * parent's `compatibility_date` moved: a behaviour change in `exec` should be a
 * deliberate edit here, visible in the diff.
 */
export const EXEC_COMPATIBILITY_DATE = '2026-10-01';

/** A short script fits comfortably; a runaway loop must not hold a slot. */
export const DEFAULT_CPU_MS = DEFAULT_EXEC_CPU_MS;
/** Hard ceiling: callers may lower it, never raise it past this. */
export const MAX_CPU_MS = MAX_EXEC_CPU_MS;

/**
 * Wall-clock ceiling for one run, independent of its CPU budget.
 *
 * `cpuMs` stops a loop that computes; it cannot stop one that only waits (a
 * `fetch()` that never answers uses no CPU). This deadline ends the invocation
 * so the caller stops waiting. The platform exposes no terminate call for a
 * loaded worker, so code abandoned this way is still bounded by `cpuMs` and
 * `subRequests`; nothing it does can outlive those.
 */
export const EXEC_WALL_CLOCK_MS = 30_000;

/**
 * Outbound subrequests per run — the `subRequests` member of the loader's
 * `limits` (`workerdResourceLimits`). Every `fetch()` (via `globalOutbound`)
 * and every `connect()` counts; a program that calls the internet in a loop
 * should fail on this instead of running until its CPU budget is gone.
 */
export const EXEC_MAX_SUBREQUESTS = 32;

/** The part of a Worker Loader stub this module needs. */
export interface ExecWorkerStub {
  getEntrypoint(name?: string, options?: unknown): unknown;
}

/**
 * What the loaded worker exposes.
 *
 * `fetch` and not a custom RPC method: the documented loader pattern calls
 * `getEntrypoint().fetch(request)`, and a custom method that itself performs a
 * subrequest back into this Worker deadlocks (the parent awaits the method while
 * the subrequest waits for the same isolate).
 */
export interface ExecEntrypoint {
  fetch(request: Request): Promise<Response>;
}

/**
 * The exports this Worker publishes to its own isolates.
 *
 * Typed structurally: `ctx.exports` is a map of constructors, and the loaded
 * worker only needs the `Fetcher` the gateway returns.
 */
export interface ExecEgressExports {
  ExecEgressGateway(options: { props: { conversationId: string } }): Fetcher;
}

/**
 * Loader ID for one conversation, program and CPU budget.
 *
 * The budget is part of the id because the loader caches the compiled worker by
 * id, and `cpuMs` is one of its `limits`: without it here, a 500 ms call would
 * reuse a worker compiled with the 2000 ms limit.
 */
export function execWorkerName(
  conversationId: string,
  codeHash: string,
  cpuMs: number
): string {
  return `${EXEC_WORKER_ID}:${conversationId}:${codeHash}:${cpuMs}`;
}

const MAX_CACHED_PROGRAMS = 8;

const execWorkers = new WeakMap<
  AgentSessionEnv,
  Map<string, Promise<ExecWorkerStub>>
>();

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

/**
 * The loaded worker for one program, loading it on first use.
 *
 * Cached per `env` and keyed by conversation + program hash + CPU budget: the
 * loaded worker carries the conversation in its env, so a cache keyed by the id
 * alone would hand user B's conversation "1" the CTX of user A's "1", and the
 * budget is baked into the compiled worker's limits.
 */
export async function openExecWorker(
  env: AgentSessionEnv,
  exports: ExecEgressExports,
  conversationId: string,
  code: string = 'return input;',
  cpuMs: number = DEFAULT_CPU_MS
): Promise<ExecWorkerStub> {
  const hash = await codeHash(code);
  const effectiveCpuMs = clampCpuMs(cpuMs);
  const key = `${conversationId}:${hash}:${effectiveCpuMs}`;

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
    exports,
    conversationId,
    code,
    hash,
    effectiveCpuMs
  );
  perInstance.set(key, loaded);
  if (perInstance.size > MAX_CACHED_PROGRAMS) {
    const oldest = perInstance.keys().next().value;
    if (oldest !== undefined) perInstance.delete(oldest);
  }
  loaded.catch(() => {
    if (perInstance.get(key) === loaded) perInstance.delete(key);
  });
  return loaded;
}

async function load(
  loader: NonNullable<AgentSessionEnv['LOADER']>,
  exports: ExecEgressExports,
  conversationId: string,
  code: string,
  hash: string,
  cpuMs: number
): Promise<ExecWorkerStub> {
  const gateway = exports.ExecEgressGateway({
    props: { conversationId },
  });

  const stub = (await loader.get(
    execWorkerName(conversationId, hash, cpuMs),
    () => execWorkerCode(code, cpuMs, gateway, conversationId)
  )) as ExecWorkerStub | undefined;

  if (!stub || typeof stub.getEntrypoint !== 'function') {
    throw new Error(
      'Worker Loader returned no executable stub for exec; refusing to run code.'
    );
  }
  return stub;
}

function execWorkerCode(
  code: string,
  cpuMs: number,
  gateway: Fetcher,
  conversationId: string
): unknown {
  return {
    compatibilityDate: EXEC_COMPATIBILITY_DATE,
    mainModule: 'exec.js',
    modules: { 'exec.js': execModule(code) },
    // Nothing but the conversation id. No `env`, no secret, no binding.
    env: { CTX: { conversationId } },
    // Every fetch() and connect() lands in the exported gateway, which applies
    // `assertEgressUrl` before it reaches the network.
    globalOutbound: gateway,
    // The platform accepts both members (`workerdResourceLimits`): CPU stops a
    // compute loop, `subRequests` stops a program that keeps calling the
    // internet.
    limits: { cpuMs, subRequests: EXEC_MAX_SUBREQUESTS },
  };
}

/** Run one program in the loaded worker and return its JSON value. */
export async function runExec(
  env: AgentSessionEnv,
  exports: ExecEgressExports,
  conversationId: string,
  code: string,
  input?: unknown,
  cpuMs: number = DEFAULT_CPU_MS
): Promise<unknown> {
  const stub = await openExecWorker(env, exports, conversationId, code, cpuMs);
  const entrypoint = stub.getEntrypoint() as ExecEntrypoint;
  const response = await entrypoint.fetch(
    new Request('https://exec.internal/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: input ?? null }),
    })
  );
  if (!response.ok) {
    throw new Error(await response.text());
  }
  const payload = (await response.json()) as { output?: unknown };
  return payload.output ?? null;
}

/**
 * The CPU budget one run actually gets.
 *
 * The single clamp rule for the whole exec path (defined in the entities next to
 * the setting it defaults from): the tool applies it so the loader id it asks for
 * matches the limit that is compiled in, and `openExecWorker` applies it again so
 * a direct caller cannot skip it. An absent or nonsensical value is the default;
 * anything else is floored and capped at `MAX_CPU_MS`, never rejected — a run with
 * a smaller budget than asked for is still a run, while an error would only teach
 * the model to retry.
 */
export function clampCpuMs(cpuMs: number): number {
  return clampExecCpuMs(cpuMs);
}

function clampWallClockMs(wallClockMs: number): number {
  if (!Number.isFinite(wallClockMs) || wallClockMs <= 0)
    return EXEC_WALL_CLOCK_MS;
  return Math.max(1, Math.floor(wallClockMs));
}

/**
 * The loaded worker's module for one program.
 *
 * The program is spliced into the module source, not evaluated at run time: a
 * deployed Worker refuses `new Function`/`eval`. The result has to cross back as
 * JSON, so `undefined` and functions become `null` and a circular value throws,
 * which the tool reports as an error.
 *
 * `__execMain` races the program against a wall-clock deadline (`wallClockMs`,
 * overridable so a test does not have to wait 30 s). `cpuMs` cannot cover a
 * program that only waits: an unanswered `fetch()` burns no CPU.
 */
export function execModule(
  code: string,
  wallClockMs: number = EXEC_WALL_CLOCK_MS
): string {
  return `
import { WorkerEntrypoint } from 'cloudflare:workers';

var nativeCpuLimit = ${clampCpuMs(DEFAULT_CPU_MS)};

async function __execMain(input) {
  var __wallMs = ${clampWallClockMs(wallClockMs)};
  var __timer = null;
  var __deadline = new Promise(function (_, reject) {
    __timer = setTimeout(function () {
      reject(new Error('exec wall-clock deadline exceeded (' + __wallMs + ' ms)'));
    }, __wallMs);
  });
  try {
    return await Promise.race([
      (async function () {
${code}
      })(),
      __deadline,
    ]);
  } finally {
    clearTimeout(__timer);
  }
}

export class ExecWorker extends WorkerEntrypoint {
  async fetch(request) {
    var ctx = this.env && this.env.CTX;
    if (!ctx || typeof ctx.conversationId !== 'string') {
      return new Response('unavailable: no exec context is bound', { status: 503 });
    }
    if (request.method !== 'POST') {
      return new Response('exec worker: POST /run', { status: 405 });
    }
    var payload = await request.json().catch(function () { return null; });
    var output;
    try {
      output = await __execMain(payload && payload.input);
    } catch (error) {
      var message = String((error && error.message) || error);
      if (message.indexOf('exec wall-clock deadline exceeded') === 0) {
        return new Response(message, { status: 504 });
      }
      throw error;
    }
    if (output === undefined) output = null;
    try {
      return Response.json({ output: output === undefined ? null : output });
    } catch (error) {
      return new Response('result is not JSON: ' + String(error), { status: 422 });
    }
  }
}

export default ExecWorker;
`;
}

/** Kept for callers that imported the old constant; it has no user code. */
export const EXEC_MODULE = execModule('return input;');
