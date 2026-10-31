/**
 * The workspace-backed file tools — the docs' Pi adapter over
 * `@cloudflare/computer`.
 *
 * Layer: Frameworks & Drivers.
 *
 * `createPiTools()` declares and executes `read`, `ls`, `find`, `grep`,
 * `write`, `edit` and `delete` against a `Workspace`, not the container, so
 * file tools keep working when the container cannot start (`wrangler dev`
 * without Docker, an image rollback, a crashed sandbox, CI).
 *
 * The registry is one per `AgentSession` object and every conversation sees it,
 * so a tool cannot be bound to one conversation's client at install time: that
 * would let conversation B read conversation A's files. Instead every call
 * resolves the client from `api.conversationId` through `WorkspaceToolbox`,
 * which caches one `LazyWorkspaceClient` per *owner* conversation (a subagent
 * child resolves to its parent) — never one per call. The Pi tools themselves
 * are built once, against a routing workspace whose filesystem forwards to the
 * client that the current call installed in `AsyncLocalStorage`.
 *
 * `edit` is deliberately not replay-safe: it is a read-all/splice/write, and a
 * recovered call that already wrote must not write a second time. `read`,
 * `ls`, `find`, `grep`, `write` and `delete` are.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LazyWorkspaceClient } from '@cloudflare/computer';
import {
  createPiTools,
  type PiTool,
  type PiToolResult,
} from '@cloudflare/computer/tools/pi-ai';
import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';

import { workspaceName } from './addressing';
import type { AgentSessionEnv } from './env';

/** Tools an interrupted call may safely repeat. */
export const REPLAY_SAFE = new Set([
  'read',
  'ls',
  'find',
  'grep',
  'write',
  'delete',
]);

/** Root the file tools see (see `workspace.ts`). */
export const WORKSPACE_ROOT = '/workspace';

/** The registry extension name; `install` replaces by name, so it is stable. */
export const WORKSPACE_EXTENSION = 'workspace';

/** What one tool call hands the Pi dispatcher. */
type PiExecute = (
  call: { id: string; name: string; arguments?: unknown },
  context: { abortSignal?: AbortSignal }
) => Promise<PiToolResult>;

/**
 * The client whose filesystem the current tool call is using.
 *
 * A module-level store rather than an argument because the Pi tools reach the
 * filesystem through the workspace object, long after the wrapper has resolved
 * the conversation. `AsyncLocalStorage` keeps two conversations that run at once
 * in the same object on their own clients.
 */
const currentClient = new AsyncLocalStorage<LazyWorkspaceClient>();

function runningClient(): LazyWorkspaceClient {
  const client = currentClient.getStore();
  if (!client) {
    throw new Error(
      'A workspace file tool ran without a conversation workspace.'
    );
  }
  return client;
}

/**
 * The filesystem the Pi tools hold.
 *
 * Every method is forwarded to the client the call installed. The proxy is one
 * object for the life of the tool set, so the file store's per-workspace write
 * locks keep working across calls, and `runtime`/`assets` stay absent: `exec`
 * and `publish` are not part of this tool set.
 */
const routedFs = new Proxy(Object.create(null) as LazyWorkspaceClient['fs'], {
  get(_target, property) {
    // Not a thenable: a proxy that answers every property with a function must
    // not make `await workspace.fs` look like a pending promise.
    if (property === 'then') return undefined;
    if (typeof property !== 'string') return undefined;
    return (...args: unknown[]) => {
      const client = runningClient();
      const method = (client.fs as unknown as Record<string, unknown>)[
        property
      ];
      if (typeof method !== 'function') {
        throw new Error(`The workspace has no fs.${property}.`);
      }
      return (method as (...values: unknown[]) => unknown).apply(
        client.fs,
        args
      );
    };
  },
});

const routedWorkspace = new Proxy(
  { fs: routedFs },
  {
    get(target, property) {
      if (property === 'fs') return routedFs;
      return undefined;
    },
  }
) as unknown as Parameters<typeof createPiTools>[0]['workspace'];

/**
 * A cached client, boxed rather than returned bare.
 *
 * `LazyWorkspaceClient` is itself a thenable, so a `Promise<LazyWorkspaceClient>`
 * would be unwrapped by `await` and dial the workspace immediately. The box
 * keeps the client lazy and the cache synchronous after the owner is known.
 */
export interface WorkspaceClientRef {
  readonly client: LazyWorkspaceClient;
}

/** What a `ToolRegistration.execute` receives from pi. */
interface ToolCallApi {
  readonly callId: string;
  readonly conversationId: string | number;
}

interface ToolCallContext {
  readonly abortSignal?: AbortSignal;
}

/**
 * One Pi declaration as a pi-durable registration.
 *
 * `createPiTools` returns its tools and its dispatcher separately; this is the
 * bridge. The schema is a `PiJSONSchema`, not TypeBox's `TSchema`, so the
 * registration is cast the same way `tools/exec.ts` casts its hand-built one.
 *
 * `clientFor` is what makes the call conversation-specific; omitting it runs
 * the dispatcher directly (used by the unit test that checks the call id and
 * abort signal reach it unchanged).
 */
export function toWorkspaceToolRegistration(
  tool: PiTool,
  execute: PiExecute,
  clientFor?: (conversationId: string) => Promise<WorkspaceClientRef>
): ToolRegistration {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    replay: REPLAY_SAFE.has(tool.name) ? 'safe' : 'unsafe',
    async execute(args: unknown, api: ToolCallApi, context: ToolCallContext) {
      const call = {
        id: api.callId,
        name: tool.name,
        arguments: args,
      };
      let result: PiToolResult;
      if (clientFor) {
        const { client } = await clientFor(String(api.conversationId));
        result = await currentClient.run(client, () =>
          execute(call, { abortSignal: context.abortSignal })
        );
      } else {
        result = await execute(call, { abortSignal: context.abortSignal });
      }
      return {
        content: result.content,
        isError: result.isError,
      };
    },
  } as unknown as ToolRegistration;
}

/** Where a tool call finds its conversation's workspace client. */
export interface WorkspaceToolSource {
  workspaceFor(conversationId: string): Promise<WorkspaceClientRef>;
}

/** The Pi file tools as registry registrations. */
export function createWorkspaceTools(
  source: WorkspaceToolSource
): ToolRegistration[] {
  const { tools, execute } = createPiTools({
    workspace: routedWorkspace,
    root: WORKSPACE_ROOT,
  });
  return tools.map((tool) =>
    toWorkspaceToolRegistration(tool, execute, (conversationId) =>
      source.workspaceFor(conversationId)
    )
  );
}

/** What the cache needs from the Durable Object that owns it. */
export interface WorkspaceToolboxOptions {
  readonly env: AgentSessionEnv;
  /** The object's own user, never a request value. */
  readonly userId: string;
  /** The conversation whose workspace `conversationId` works in (parent for a child). */
  workspaceConversation(conversationId: string): Promise<string>;
  /** Dial the workspace DO called `name`; the object passes `getWorkspace(...)`. */
  openWorkspace(name: string): LazyWorkspaceClient;
}

/**
 * One client per owner conversation, plus the tool set that routes to them.
 *
 * The map lives as long as the Durable Object instance: a client is dialled on
 * the first tool call that needs it and reused for every later call, because the
 * RPC layer never collects remote stubs on its own. `dispose()` empties it; an
 * evicted object drops it with the isolate.
 */
export class WorkspaceToolbox {
  readonly env: AgentSessionEnv;
  private readonly options: WorkspaceToolboxOptions;
  private readonly clients = new Map<string, LazyWorkspaceClient>();
  private tools?: ToolRegistration[];
  private cachedExtension?: Extension;

  constructor(options: WorkspaceToolboxOptions) {
    this.options = options;
    this.env = options.env;
  }

  /** The registry extension, built once on first install. */
  extension(): Extension {
    this.cachedExtension ??= {
      name: WORKSPACE_EXTENSION,
      tools: this.registrations(),
    };
    return this.cachedExtension;
  }

  /** The registrations, built once. */
  registrations(): readonly ToolRegistration[] {
    this.tools ??= createWorkspaceTools({
      workspaceFor: (conversationId) => this.workspaceFor(conversationId),
    });
    return this.tools;
  }

  /** Close every cached client. Safe to call more than once. */
  dispose(): void {
    for (const client of this.clients.values()) client[Symbol.dispose]();
    this.clients.clear();
  }

  private async workspaceFor(
    conversationId: string
  ): Promise<WorkspaceClientRef> {
    // A subagent child shares its parent's workspace or it would start with an
    // empty view and write files the parent cannot see.
    const owner = await this.options.workspaceConversation(conversationId);
    const cached = this.clients.get(owner);
    if (cached) return { client: cached };
    const client = this.options.openWorkspace(
      workspaceName(this.options.userId, owner)
    );
    this.clients.set(owner, client);
    return { client };
  }
}

/**
 * The extension to install, or `null` when this prompt may not have it.
 *
 * Mirrors `execToolExtension`: the binding is checked first, then the gate. A
 * half-wired Worker (flag on, no `WORKSPACE`) degrades to today's container
 * tools instead of throwing when the model calls one.
 */
export function workspaceToolExtension(input: {
  allowed: boolean;
  toolbox: WorkspaceToolbox;
}): Extension | null {
  if (!input.toolbox.env.WORKSPACE) return null;
  if (!input.allowed) return null;
  return input.toolbox.extension();
}
