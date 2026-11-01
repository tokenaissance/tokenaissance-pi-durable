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
 *
 * Phase 1 has two filesystems (`docs/COMPUTER_PLAN.md` §2): these tools write
 * the SQLite workspace, while `bash` still writes the container. `WorkspaceBridge`
 * closes that gap around each call: `write`/`edit`/`delete` are mirrored into the
 * container through the conversation's Sandbox stub (best effort), and a `read`
 * or `edit` that misses in the workspace is imported from the container once
 * before the tool retries. The bridge is built per call from the same client the
 * call routes to and a `BridgeContainerFs` over the Sandbox stub, so the two
 * ports the unit test records are the real surfaces, not a second client.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LazyWorkspaceClient } from '@cloudflare/computer';
import {
  createPiTools,
  type PiTool,
  type PiToolResult,
} from '@cloudflare/computer/tools/pi-ai';
import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';

import { sandboxName, workspaceName } from './addressing';
import type { AgentSessionEnv } from './env';
import type { SandboxStub } from './sandbox-env';
import {
  isMissingError,
  WorkspaceBridge,
  type BridgeContainerFs,
  type BridgeWorkspaceFs,
} from './workspace-bridge';
import { EXEC_BACKEND_ID } from './workspace-ids';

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
 * One tool call's routing state.
 *
 * A module-level store rather than an argument because the Pi tools reach the
 * filesystem through the workspace object, long after the wrapper has resolved
 * the conversation. `AsyncLocalStorage` keeps two conversations that run at once
 * in the same object on their own clients and bridges.
 */
interface ActiveWorkspaceCall {
  readonly client: LazyWorkspaceClient;
  /** Which Pi tool is running; only `read`/`edit` fall back to the container. */
  readonly tool: string;
  readonly bridge?: WorkspaceBridge;
  /**
   * POSIX mode for the workspace write the bridge has in flight.
   *
   * `WorkspaceFileStore.write` passes the existing file's mode so an overwrite
   * keeps the executable bit; `BridgeWorkspaceFs.writeFile` predates that and
   * takes only bytes, so the mode is carried here for the duration of one call.
   */
  mode?: number;
}

const currentCall = new AsyncLocalStorage<ActiveWorkspaceCall>();

function runningCall(): ActiveWorkspaceCall {
  const call = currentCall.getStore();
  if (!call) {
    throw new Error(
      'A workspace file tool ran without a conversation workspace.'
    );
  }
  return call;
}

function runningClient(): LazyWorkspaceClient {
  return runningCall().client;
}

/** The workspace side of the bridge: the client the current call routed to. */
const bridgeWorkspace: BridgeWorkspaceFs = {
  async readFile(path, encoding) {
    const { fs } = runningClient();
    const read = fs.readFile as unknown as (
      path: string,
      encoding?: 'utf8'
    ) => Promise<string | Uint8Array | ReadableStream<Uint8Array>>;
    return read.call(fs, path, encoding);
  },
  async writeFile(path, content) {
    const call = runningCall();
    const { fs } = call.client;
    const write = fs.writeFile as unknown as (
      path: string,
      content: string | Uint8Array,
      options?: { mode?: number }
    ) => Promise<void>;
    await write.call(
      fs,
      path,
      content,
      call.mode === undefined ? undefined : { mode: call.mode }
    );
  },
  async rm(path, options) {
    const { fs } = runningClient();
    const remove = fs.rm as unknown as (
      path: string,
      options?: { recursive?: boolean }
    ) => Promise<void>;
    await remove.call(fs, path, options);
  },
};

function forward(
  client: LazyWorkspaceClient,
  property: string,
  args: unknown[]
): unknown {
  const method = (client.fs as unknown as Record<string, unknown>)[property];
  if (typeof method !== 'function') {
    throw new Error(`The workspace has no fs.${property}.`);
  }
  return (method as (...values: unknown[]) => unknown).apply(client.fs, args);
}

/**
 * Import a workspace miss from the container, then let the caller retry.
 *
 * A container that also lacks the path preserves the workspace's own error so
 * the tool still answers "file not found"; any other container failure (a dead
 * sandbox, a broken RPC) is a real fault and propagates.
 */
async function importOnMiss(
  call: ActiveWorkspaceCall,
  path: string,
  miss: unknown
): Promise<void> {
  try {
    await call.bridge!.read(path);
  } catch (error) {
    if (isMissingError(error)) throw miss;
    throw error;
  }
}

async function readThrough(
  call: ActiveWorkspaceCall,
  args: unknown[]
): Promise<unknown> {
  try {
    return await forward(call.client, 'readFile', args);
  } catch (error) {
    if (!isMissingError(error)) throw error;
    await importOnMiss(call, String(args[0]), error);
    return forward(call.client, 'readFile', args);
  }
}

async function statThrough(
  call: ActiveWorkspaceCall,
  property: string,
  args: unknown[]
): Promise<unknown> {
  try {
    return await forward(call.client, property, args);
  } catch (error) {
    if (!isMissingError(error)) throw error;
    await importOnMiss(call, String(args[0]), error);
    return forward(call.client, property, args);
  }
}

/**
 * The filesystem the Pi tools hold.
 *
 * Every method is forwarded to the client the call installed. The proxy is one
 * object for the life of the tool set, so the file store's per-workspace write
 * locks keep working across calls, and `runtime`/`assets` stay absent: `exec`
 * and `publish` are not part of this tool set.
 *
 * With a bridge, mutations go through it and a read-shaped miss is imported
 * first. `write` is the one exception on the read fallback: a new file is a
 * normal workspace miss, so probing the container for it would add a read to
 * every write.
 */
const routedFs = new Proxy(Object.create(null) as LazyWorkspaceClient['fs'], {
  get(_target, property) {
    // Not a thenable: a proxy that answers every property with a function must
    // not make `await workspace.fs` look like a pending promise.
    if (property === 'then') return undefined;
    if (typeof property !== 'string') return undefined;
    return (...args: unknown[]) => {
      const call = runningCall();
      if (call.bridge) {
        if (property === 'writeFile') {
          const [path, content, options] = args as [
            string,
            string | Uint8Array,
            { mode?: number } | undefined,
          ];
          call.mode = options?.mode;
          return call.bridge
            .write(path, content)
            .finally(() => (call.mode = undefined));
        }
        if (property === 'rm') {
          return call.bridge.delete(String(args[0])).then(() => undefined);
        }
        if (
          (call.tool === 'read' || call.tool === 'edit') &&
          property === 'readFile'
        ) {
          return readThrough(call, args);
        }
        if (
          (call.tool === 'read' || call.tool === 'edit') &&
          (property === 'stat' || property === 'lstat')
        ) {
          return statThrough(call, property, args);
        }
      }
      return forward(call.client, property, args);
    };
  },
});

/**
 * The one backend the workspace host, described the way `createExecTool` reads
 * it: `callable` means the module source is the program (JavaScript), not a
 * shell command line.
 */
const EXEC_BACKENDS = [
  {
    id: EXEC_BACKEND_ID,
    callable: true,
    description: 'Runs JavaScript module source against this workspace.',
  },
];

/**
 * The runtime the `exec` tool holds (phase 2).
 *
 * Same routing idea as the filesystem: the tool set is one object for the life
 * of the session, so a call made in conversation A must run in A's workspace
 * runtime, not in whichever conversation installed the extension.
 */
const routedRuntime = new Proxy(
  Object.create(null) as LazyWorkspaceClient['runtime'],
  {
    get(_target, property) {
      if (property === 'then') return undefined;
      if (typeof property !== 'string') return undefined;
      // `createExecTool` reads the backend list while it builds the declaration,
      // before any call exists to route. The list is static, so answer it here.
      if (property === 'backends') return () => EXEC_BACKENDS;
      return (...args: unknown[]) => {
        const runtime = runningCall().client.runtime as unknown as Record<
          string,
          (...inner: unknown[]) => unknown
        >;
        const method = runtime[property];
        if (typeof method !== 'function') return undefined;
        return method.apply(runtime, args);
      };
    },
  }
);

const routedWorkspace = new Proxy(
  { fs: routedFs, runtime: routedRuntime },
  {
    get(target, property) {
      if (property === 'fs') return routedFs;
      if (property === 'runtime') return routedRuntime;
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
  /**
   * The conversation's container, when this deployment binds `SANDBOX` and the
   * caller wants the phase-1 mirror/import. Omitted in unit tests that have no
   * container; the tools then behave as pure workspace tools.
   */
  readonly container?: BridgeContainerFs;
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
        const { client, container } = await clientFor(
          String(api.conversationId)
        );
        const active: ActiveWorkspaceCall = {
          client,
          tool: tool.name,
          // One bridge per call: the workspace side forwards to the routed
          // client, the container side is the conversation's Sandbox stub.
          ...(container
            ? {
                bridge: new WorkspaceBridge({
                  workspace: bridgeWorkspace,
                  container,
                }),
              }
            : {}),
        };
        result = await currentCall.run(active, () =>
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

/**
 * The bridge's container port, over one conversation's Sandbox stub.
 *
 * The stub is the object `bash` and `/files` already use; the bridge adds no
 * second client and no second container. `sessionId` is the Sandbox name
 * (`sandboxName`, not `workspaceName`) — the session's own workspace prefix,
 * which phase 1 keeps on the same object.
 */
export function sandboxContainerFs(
  sandbox: SandboxStub,
  sessionId: string
): BridgeContainerFs {
  return {
    async readFile(path) {
      return (await sandbox.readFile(sessionId, path)).body;
    },
    writeFile(path, content) {
      return sandbox.writeFile(sessionId, path, content);
    },
    remove(path) {
      return sandbox.remove(sessionId, path);
    },
  };
}

/** The Pi file tools as registry registrations. */
export function createWorkspaceTools(
  source: WorkspaceToolSource,
  execAllowed = false
): ToolRegistration[] {
  const { tools, execute } = createPiTools({
    workspace: routedWorkspace,
    root: WORKSPACE_ROOT,
    // `{}` offers no backend, so `exec` is absent exactly as it is for an
    // account outside the allowlist; the gate is the only thing that flips it.
    exec: execAllowed ? { [EXEC_BACKEND_ID]: {} } : {},
  });
  return tools.map((tool) =>
    toWorkspaceToolRegistration(tool, execute, (conversationId) =>
      source.workspaceFor(conversationId)
    )
  );
}

/** The bindings the toolbox reads; `SANDBOX` is optional so a test needs only `WORKSPACE`. */
type WorkspaceEnv = AgentSessionEnv & {
  readonly SANDBOX?: DurableObjectNamespace;
};

/** What the cache needs from the Durable Object that owns it. */
export interface WorkspaceToolboxOptions {
  readonly env: WorkspaceEnv;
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
 *
 * A second map holds the bridge's container port per owner. It is a dozen lines
 * over an RPC stub, not a filesystem client of its own, so it is cheap to keep
 * beside the workspace client and must follow the same lifecycle.
 */
export class WorkspaceToolbox {
  readonly env: WorkspaceEnv;
  private readonly options: WorkspaceToolboxOptions;
  private readonly clients = new Map<string, LazyWorkspaceClient>();
  private readonly containers = new Map<string, BridgeContainerFs>();
  private tools?: ToolRegistration[];
  private cachedExtension?: Extension;
  private execAllowed = false;

  constructor(options: WorkspaceToolboxOptions) {
    this.options = options;
    this.env = options.env;
  }

  /**
   * Flip the `exec` gate. The registrations are rebuilt because `exec` is
   * declared at construction time: a cached tool list would keep offering it
   * after the account lost the gate.
   */
  setExecAllowed(allowed: boolean): void {
    if (this.execAllowed === allowed) return;
    this.execAllowed = allowed;
    this.tools = undefined;
    this.cachedExtension = undefined;
  }

  /** The registry extension, built once per gate state. */
  extension(): Extension {
    this.cachedExtension ??= {
      name: WORKSPACE_EXTENSION,
      tools: this.registrations(),
    };
    return this.cachedExtension;
  }

  /** The registrations, built once. */
  registrations(): readonly ToolRegistration[] {
    this.tools ??= createWorkspaceTools(
      {
        workspaceFor: (conversationId) => this.workspaceFor(conversationId),
      },
      this.execAllowed
    );
    return this.tools;
  }

  /** Close every cached client. Safe to call more than once. */
  dispose(): void {
    for (const client of this.clients.values()) client[Symbol.dispose]();
    this.clients.clear();
    this.containers.clear();
  }

  private async workspaceFor(
    conversationId: string
  ): Promise<WorkspaceClientRef> {
    // A subagent child shares its parent's workspace or it would start with an
    // empty view and write files the parent cannot see.
    const owner = await this.options.workspaceConversation(conversationId);
    const container = this.containerFor(owner);
    const cached = this.clients.get(owner);
    if (cached) return { client: cached, ...(container ? { container } : {}) };
    const client = this.options.openWorkspace(
      workspaceName(this.options.userId, owner)
    );
    this.clients.set(owner, client);
    return { client, ...(container ? { container } : {}) };
  }

  /**
   * The bridge's container side for `owner`, or `undefined` when the deployment
   * has no `SANDBOX` binding. Absent is a working tool set without the mirror,
   * never an error on the first file call.
   */
  private containerFor(owner: string): BridgeContainerFs | undefined {
    const binding = this.env.SANDBOX;
    if (!binding) return undefined;
    const cached = this.containers.get(owner);
    if (cached) return cached;
    const sessionId = sandboxName(this.options.userId, owner);
    const container = sandboxContainerFs(
      binding.getByName(sessionId) as unknown as SandboxStub,
      sessionId
    );
    this.containers.set(owner, container);
    return container;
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
