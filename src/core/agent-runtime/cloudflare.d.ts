/**
 * Minimal ambient types for the Worker runtime.
 *
 * Why not `@cloudflare/workers-types` in `tsconfig.types`: those globals
 * redefine `fetch` / `Response` / `WebSocket`, which breaks the DOM-typed
 * React code in this repo (`Response.json()` comes back as `unknown`, etc.).
 * The full runtime types are still available for a Workers-only typecheck;
 * this file only states the members the Durable Objects actually touch.
 */

declare module 'cloudflare:workers' {
  /** Shared surface of `DurableObjectState.storage`, narrowed to SQL use. */
  export interface DurableObjectStorage {
    readonly sql: {
      exec(query: string, ...bindings: unknown[]): SqlStorageCursor;
    };
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    list<T>(options?: {
      prefix?: string;
      limit?: number;
    }): Promise<Map<string, T>>;
    delete(key: string): Promise<boolean>;
    setAlarm(at: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  }

  export interface SqlStorageCursor extends Iterable<Record<string, unknown>> {
    toArray(): Record<string, unknown>[];
    readonly rowsRead: number;
    readonly rowsWritten: number;
  }

  /** The container bound to this object by `containers` in wrangler config. */
  export interface Container {
    readonly running: boolean;
    readonly images: Record<string, unknown>;
    start(options: {
      image: unknown;
      instance?: string;
      enableInternet?: boolean;
      env?: Record<string, string>;
      entrypoint?: string[];
    }): void;
    /**
     * Promise-returning in the runtime (`Container.setInactivityTimeout`):
     * resolving it means the timeout is armed, so a caller that clears state
     * afterwards must await it first.
     */
    setInactivityTimeout(ms: number): Promise<void>;
    /** Resolves once the container has actually stopped, not when it is asked to. */
    destroy(): Promise<void>;
    exec(
      argv: string[],
      options?: {
        cwd?: string;
        env?: Record<string, string>;
        user?: string;
        signal?: AbortSignal;
      }
    ): Promise<ExecProcess>;
  }

  export interface ExecProcess {
    readonly pid: number | undefined;
    readonly stdin: WritableStream<Uint8Array> | null;
    /** Null when the host was asked to ignore that stream. */
    readonly stdout: ReadableStream<Uint8Array> | null;
    readonly stderr: ReadableStream<Uint8Array> | null;
    /** The process's own exit status, resolved when it exits. */
    readonly exitCode: Promise<number>;
    output(): Promise<{
      exitCode: number;
      stdout: Uint8Array;
      stderr: Uint8Array;
    }>;
    kill(signal?: string): void;
  }

  export class DurableObjectState {
    readonly id: { toString(): string; name?: string };
    readonly storage: DurableObjectStorage;
    readonly container?: Container;
    /**
     * Classes this Worker exports (`exports.cloudflare.ts`). The runtime types
     * have this; this shim only needs the fact that it exists.
     */
    readonly exports: Record<string, (...args: never[]) => unknown>;
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  }

  export class DurableObject<E = unknown> {
    constructor(ctx: DurableObjectState, env: E);
    protected readonly ctx: DurableObjectState;
    protected readonly env: E;
  }

  export class WorkerEntrypoint<E = unknown, P = unknown> {
    constructor(ctx: { props: P; env: E }, env: E);
    protected readonly ctx: { props: P; env: E };
    protected readonly env: E;
  }
}

/** Same shape as `DurableObjectState`, for direct references. */
type DurableObjectState = import('cloudflare:workers').DurableObjectState;
/** The container type `@cloudflare/sandbox`'s `Files` expects. */
type Container = import('cloudflare:workers').Container;
type ExecProcess = import('cloudflare:workers').ExecProcess;

interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null
  ): Promise<unknown>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<{
    objects: Array<{ key: string; size: number }>;
    truncated: boolean;
  }>;
}

interface R2ObjectBody {
  readonly key: string;
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

/**
 * A service/Worker binding. Declared here rather than imported: this repo
 * deliberately does not pull in the global Workers types (see the note at the
 * top of this file), and `EGRESS` is the only fetcher-shaped binding read.
 */
interface Fetcher {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}

interface DurableObjectNamespace<D = unknown> {
  idFromName(name: string): DurableObjectId;
  idFromString(id: string): DurableObjectId;
  get(id: DurableObjectId): D;
  getByName(name: string): D;
  newUniqueId(options?: { jurisdiction?: string }): DurableObjectId;
}

interface DurableObjectId {
  toString(): string;
  readonly name?: string;
}
