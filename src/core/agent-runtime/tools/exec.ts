/**
 * `exec` — run model-written code in a worker of its own.
 *
 * Layer: Frameworks & Drivers. The isolation lives in `exec-worker.ts`; this
 * is the adapter pi calls: validate the two arguments, open the conversation's
 * loaded worker, run the code, and return its JSON value.
 *
 * Off by default and gated twice:
 *
 * - the deployment must bind `LOADER` (without it, `runExec` cannot
 *   load anything, so the extension is never built);
 * - `agent_exec_enabled` must be truthy and the conversation's user must be in
 *   `agent_exec_allowlist` (empty allowlist = nobody).
 *
 * The request path evaluates the config gate against the signed-in user, and
 * `AgentSession.submit` installs or removes the extension before the run
 * starts. `allowed()` is repeated inside `execute` as the second line: a run
 * that was already snapshotted must not keep a tool the account lost.
 *
 * `replay: 'unsafe'` because the code runs. A retried call must not execute
 * twice; pi surfaces it as "may have partially run".
 */
import { logAgent } from '@/server/agent/telemetry';
import {
  defineTool,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable';

import type { AgentSessionEnv } from '../env';
import {
  clampCpuMs,
  DEFAULT_CPU_MS,
  MAX_CPU_MS,
  runExec,
  type ExecEgressExports,
} from '../exec-worker';

/** JSON, as pi's tool `details` requires. Declared here because the package
 * exports `JsonObject` but not the value union. */
type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** The name the model sees. */
export const EXEC_TOOL = 'exec';
/** The registry extension name; `install` replaces by name, so it is stable. */
export const EXEC_EXTENSION = 'exec';

/** A thrown error is useful to the model, but not at arbitrary length. */
export const EXEC_ERROR_MAX_CHARS = 4_096;
/** A result is context, not storage; one runaway array must not eat the window. */
export const EXEC_OUTPUT_MAX_CHARS = 20_000;

/** What the tool needs from the Durable Object that hosts it. */
export interface ExecToolHost {
  /** The object's bindings, including `LOADER` and the egress secret. */
  readonly env: AgentSessionEnv;
  /** The object's own exports, for `globalOutbound`. */
  readonly exports: ExecEgressExports;
  /** The gate for the account this object belongs to. Default: false. */
  allowed(): boolean;
  /**
   * The deployment's default budget for a call that names none, from
   * `agent_exec_cpu_ms` and clamped by the caller. Default: `DEFAULT_CPU_MS`.
   */
  defaultCpuMs?: number;
}

type ExecDetails = {
  output?: JsonValue;
};

/** The model-facing result envelope. */
interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  details?: ExecDetails;
}

export function createExecTool(host: ExecToolHost): ToolRegistration {
  // The deployment's default, resolved once per extension: the model's `cpuMs`
  // still wins, this is only what "no cpuMs" means on this deployment.
  const defaultCpuMs = clampCpuMs(host.defaultCpuMs ?? DEFAULT_CPU_MS);

  return defineTool({
    name: EXEC_TOOL,
    // It runs code: an interrupted call may have had effects.
    replay: 'unsafe',
    // Nothing here touches the workspace or the container, so a round of
    // independent snippets may run at once.
    executionMode: 'parallel',
    description: `Run a short JavaScript program in an isolated worker with no files, no shell and no workspace — only CPU and the public internet (through an egress proxy that refuses private addresses). \`code\` is the body of an async function: use \`return\` for the result and read the optional \`input\` value. The result must be JSON-serialisable; it comes back as { output }. \`cpuMs\` sets the CPU budget: ${defaultCpuMs} ms by default, at most ${MAX_CPU_MS} ms; a larger value is lowered to ${MAX_CPU_MS} rather than rejected. The budget bounds computing, not waiting — a program that only awaits still ends at the wall-clock deadline. Do not start long loops.`,
    parameters: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description:
            'JavaScript source for an async function body, e.g. "const r = await fetch(url); return await r.json()".',
        },
        input: {
          description:
            'Optional JSON value bound to `input` inside the code. Useful for passing data without embedding it in the source.',
        },
        cpuMs: {
          type: 'number',
          description: `Optional CPU budget in milliseconds, 1–${MAX_CPU_MS}. Defaults to ${defaultCpuMs}; values above ${MAX_CPU_MS} are clamped down to it.`,
        },
      },
      required: ['code'],
    },
    async execute(args, api): Promise<ToolResult> {
      if (!host.allowed()) {
        return errorResult(
          'exec is not enabled for this account. An administrator must turn it on and add this user to the allowlist.'
        );
      }

      const code = typeof args.code === 'string' ? args.code : '';
      if (!code.trim()) {
        return errorResult('`code` is required: pass the JavaScript to run.');
      }

      // Precedence: the model's `cpuMs` → this deployment's default → `DEFAULT_CPU_MS`.
      // A number goes through the clamp the loader also applies, so the id this asks
      // for is the budget that gets compiled in; a value of another type is treated as
      // absent instead of failing the call, because the model reading a type error
      // would only retry with the same guess.
      const cpuMs =
        typeof args.cpuMs === 'number' ? clampCpuMs(args.cpuMs) : defaultCpuMs;

      try {
        logAgent('exec.start', {
          conversationId: String(api.conversationId),
          // The effective budget, so an operator can tell a clamped request from an
          // honest one; the model is not told, since the result is `{ output }`.
          cpuMs,
        });
        // The code is part of the loaded module's source: a deployed Worker
        // refuses `new Function`, so the loader compiles each program instead.
        const output = (await runExec(
          host.env,
          host.exports,
          String(api.conversationId),
          code,
          args.input,
          cpuMs
        )) as JsonValue;
        logAgent('exec.done', { conversationId: String(api.conversationId) });
        const serialized = JSON.stringify({ output });
        if (serialized.length > EXEC_OUTPUT_MAX_CHARS) {
          // Say so rather than returning a truncated document: a half JSON
          // value is worse than an error the model can react to.
          return errorResult(
            `The result is ${serialized.length} characters; the limit is ${EXEC_OUTPUT_MAX_CHARS}. Return a summary or a slice instead.`
          );
        }
        return {
          content: [{ type: 'text', text: serialized }],
          details: { output },
        };
      } catch (error) {
        logAgent('exec.failed', { message: errorMessage(error) });
        return errorResult(errorMessage(error));
      }
    },
  }) as unknown as ToolRegistration;
}

/**
 * The extension to install, or `null` when this prompt may not have it.
 *
 * `LOADER` first: a deployment without the binding cannot run code at all, and
 * a tool that answers "unavailable" is worse than a tool the model never sees.
 */
export function execToolExtension(
  env: AgentSessionEnv,
  host: ExecToolHost
): Extension | null {
  if (!env.LOADER) return null;
  if (!host.allowed()) return null;
  return { name: EXEC_EXTENSION, tools: [createExecTool(host)] };
}

/** An expected refusal: the model reads it, the round still completes. */
function errorResult(text: string): ToolResult {
  return {
    content: [{ type: 'text', text }],
    isError: true,
  };
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length <= EXEC_ERROR_MAX_CHARS
    ? text
    : `${text.slice(0, EXEC_ERROR_MAX_CHARS)}…`;
}
