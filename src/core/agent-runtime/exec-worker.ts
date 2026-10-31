/**
 * The isolated `exec` runtime — skeleton, phase ② of docs/IMPLEMENTATION.md.
 *
 * Layer: Frameworks & Drivers.
 *
 * A run's code is meant to execute in a worker of its own, loaded from a static
 * ES module string, with an env built here rather than handed down. That
 * boundary is the whole feature: the parent Durable Object's `env` holds
 * `CLOUDFLARE_API_KEY`, `AGENT_SETTLE_SECRET`, `SELF`, `SESSION`, `SANDBOX` and
 * `LOADER`, and a loaded worker that receives `this.env` can read all of them.
 * The sub-worker below gets exactly one binding, `CTX`.
 *
 * Nothing calls this yet — the `exec` tool is deliberately not registered.
 *
 * TODO(②): register the tool at the one place tools are added:
 * `src/core/agent-runtime/agent-session.ts`, the `registry.install({ name:
 * 'fetch-url', … })` block in the constructor. It waits because ③ decides the
 * subagent depth policy and which conversation's workspace a run owns; that
 * ordering is what the `CTX` stub must point at. Registering now would freeze
 * an interface before the parent/child boundary exists, and the model would get
 * a tool that can only answer `unavailable`.
 */
import type { AgentSessionEnv } from './env';

/**
 * Stable loader name. `v1` is the runtime contract, not a code version.
 *
 * The conversation is appended by `execWorkerName()`. The loader caches an
 * isolate by ID and only calls the code callback when it needs a new one, so
 * the same ID must always describe the same `WorkerCode` — and this worker's
 * `env` carries the conversation. A constant ID would hand the second
 * conversation the first one's `CTX`.
 */
export const EXEC_WORKER_ID = 'tokenaissance-exec-v1';

/** Loader ID for one conversation: stable, and distinct per conversation. */
export function execWorkerName(conversationId: string): string {
  return `${EXEC_WORKER_ID}:${conversationId}`;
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

/** What the loaded worker may call. `run` refuses until it is wired. */
export interface ExecContext {
  readonly conversationId: string;
  run(code: string, input?: unknown): Promise<never>;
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
const execWorkers = new WeakMap<
  AgentSessionEnv,
  Map<string, Promise<ExecWorkerStub>>
>();

/**
 * The loaded worker for `conversationId`, loading it on first use.
 *
 * Safe to call per run: after the first call this returns the cached promise,
 * and the loader is not invoked again. Without the `LOADER` binding it rejects
 * — which is the only behaviour change this phase could cause, and no
 * production path calls it yet.
 */
export function openExecWorker(
  env: AgentSessionEnv,
  conversationId: string,
  cpuMs: number = DEFAULT_CPU_MS
): Promise<ExecWorkerStub> {
  let perInstance = execWorkers.get(env);
  if (!perInstance) {
    perInstance = new Map();
    execWorkers.set(env, perInstance);
  }

  const cached = perInstance.get(conversationId);
  if (cached) return cached;

  const loader = env.LOADER;
  if (!loader) {
    return Promise.reject(
      new Error(
        'Worker Loader (LOADER) is not bound on this deployment, so exec is unavailable.'
      )
    );
  }

  const loaded = load(loader, env, conversationId, clampCpuMs(cpuMs));
  perInstance.set(conversationId, loaded);
  loaded.catch(() => {
    if (perInstance.get(conversationId) === loaded) {
      perInstance.delete(conversationId);
    }
  });
  return loaded;
}

async function load(
  loader: NonNullable<AgentSessionEnv['LOADER']>,
  env: AgentSessionEnv,
  conversationId: string,
  cpuMs: number
): Promise<ExecWorkerStub> {
  const stub = (await loader.get(execWorkerName(conversationId), () =>
    execWorkerCode(env, conversationId, cpuMs)
  )) as ExecWorkerStub | undefined;

  if (!stub || typeof stub.getEntrypoint !== 'function') {
    throw new Error(
      'Worker Loader returned no executable stub for exec; refusing to run code.'
    );
  }
  return stub;
}

function execWorkerCode(
  env: AgentSessionEnv,
  conversationId: string,
  cpuMs: number
): unknown {
  return {
    compatibilityDate: EXEC_COMPATIBILITY_DATE,
    mainModule: 'exec.js',
    modules: { 'exec.js': EXEC_MODULE },
    // The boundary of ②: this is built from scratch, never `env` itself.
    env: { CTX: execContext(conversationId) },
    // Unset EGRESS means no outbound at all. Passing `undefined` here would
    // fall back to the runtime's default — the whole internet, unfiltered.
    globalOutbound: env.EGRESS ?? null,
    limits: { cpuMs },
  };
}

/**
 * The per-conversation context the loaded worker sees.
 *
 * This is a plain object, not an RPC stub: the documented way to hand a loaded
 * worker a callable binding is a `WorkerEntrypoint` class exported by this
 * Worker and passed as `ctx.exports.<Class>({ props })`. Adding that class is
 * the other lane's work, so this is the fallback: the conversation id plus a
 * `run` that refuses.
 *
 * `run` is non-enumerable on purpose. `WorkerCode.env` is transferred with the
 * structured clone algorithm, which copies own enumerable properties — an
 * enumerable function makes `LOADER.get()` throw `DataCloneError` before the
 * worker ever loads. Non-enumerable, the object crosses as
 * `{ conversationId }`, the loaded module's `typeof ctx.run === 'function'`
 * guard sees the gap, and both sides fail closed. A live deploy needs the real
 * service/DO stub before this binding can execute anything.
 */
function execContext(conversationId: string): ExecContext {
  const context = { conversationId } as ExecContext;
  Object.defineProperty(context, 'run', {
    enumerable: false,
    value: async (_code: string, _input?: unknown): Promise<never> => {
      throw new Error('unavailable: the exec context is not wired to a DO yet');
    },
  });
  return Object.freeze(context);
}

function clampCpuMs(cpuMs: number): number {
  if (!Number.isFinite(cpuMs) || cpuMs <= 0) return DEFAULT_CPU_MS;
  return Math.max(1, Math.min(Math.floor(cpuMs), MAX_CPU_MS));
}

/**
 * The one inline module the loaded worker runs.
 *
 * The module is a string rather than a file because `WorkerCode.modules` takes
 * module source: the loaded worker never imports the parent's bundle, and the
 * exact bytes it runs stay visible in this diff. It fails closed in both
 * branches — if `CTX` did not survive the structured clone, the `typeof` guard
 * throws before touching anything.
 */
const EXEC_MODULE = `
import { WorkerEntrypoint } from 'cloudflare:workers';

/**
 * The loaded worker's entrypoint. Inert on purpose: no tool is registered yet
 * and the context it would run against is a placeholder, so it refuses rather
 * than pretending to execute.
 */
export class ExecWorker extends WorkerEntrypoint {
  async run(code, input) {
    const ctx = this.env && this.env.CTX;
    if (!ctx || typeof ctx.run !== 'function') {
      throw new Error('unavailable: no exec context is bound');
    }
    return ctx.run(code, input);
  }

  async fetch() {
    return new Response('exec worker: unavailable', { status: 503 });
  }
}

export default ExecWorker;
`;
