/**
 * Worker bindings for the agent runtime.
 *
 * Layer: Frameworks & Drivers.
 *
 * These are the bindings `wrangler.jsonc` declares; keep the two in sync.
 * Nothing in `src/modules/agent/**` may import this file — ports describe what
 * the inner layers need, this describes what the platform gives us.
 */

/** What the Sandbox DO needs from the platform. */
export interface SandboxEnv {
  /** S3/R2 bucket that `DirectoryBackup` writes to, when workspace backups are on. */
  readonly BACKUPS?: R2Bucket;
}

/** What the AgentSession DO needs from the platform. */
export interface AgentSessionEnv extends SandboxEnv {
  /**
   * Model access. pi resolves credentials through `HarnessOptions.env`, which
   * we back with these same bindings.
   */
  readonly CLOUDFLARE_API_KEY?: string;
  readonly CLOUDFLARE_ACCOUNT_ID?: string;
  /** Model id on `cloudflare-workers-ai`; the default below is the fallback. */
  readonly AI_MODEL?: string;
  /**
   * Which provider generation uses:
   * - `gateway` — AI Gateway (needs CLOUDFLARE_GATEWAY_ID); caching, retries,
   *   logging and model routing included
   * - `faux`    — pi-ai's deterministic provider, for tests without a model
   * - unset     — Cloudflare Workers AI over REST (CLOUDFLARE_API_KEY + ACCOUNT_ID)
   */
  readonly AI_PROVIDER?: string;

  /**
   * The `ai` binding, required by `AI_PROVIDER=gateway-binding` (the keyless
   * gateway route). Declared structurally so this file needs no import.
   */
  /**
   * The Worker version this object was created under, from the
   * `version_metadata` binding. Absent locally (`wrangler dev` without it).
   */
  readonly CF_VERSION_METADATA?: {
    id?: string;
    tag?: string;
    timestamp?: string;
  };

  readonly AI?: {
    readonly aiGatewayLogId: string | null;
    fetch?(
      input: Request | string | URL,
      init?: RequestInit
    ): Promise<Response>;
  };

  /** The AI Gateway's name, required when `AI_PROVIDER=gateway`. */
  readonly CLOUDFLARE_GATEWAY_ID?: string;

  /**
   * Browser Rendering ("Browser Run") binding, used by the `fetch_url` tool.
   *
   * Keyless on purpose: the session object launches a remote browser over this
   * binding instead of storing an API token. Absent when the deployment does not
   * declare it, and the tool then explains that instead of failing obscurely.
   */
  /**
   * The Worker itself, bound as a service so the Durable Object can ask the
   * request path to write the credit tables (modules own them; the object cannot).
   */
  readonly SELF?: {
    fetch(input: string | Request, init?: RequestInit): Promise<Response>;
  };
  /** Shared secret for the self-binding settlement call. */
  readonly AGENT_SETTLE_SECRET?: string;

  readonly BROWSER?: {
    launch?(options?: unknown): Promise<{
      sessionId: string;
      webSocket: unknown;
    }>;
  };

  /**
   * Worker Loader, the isolated runtime for the `exec` tool —
   * docs/IMPLEMENTATION.md §6.
   *
   * `get()` returns a loaded-worker stub. The platform's own signature is
   * synchronous; it is declared as a promise here because that is how this
   * module consumes it (`await` accepts either) and because a test stub is
   * easier to write that way. The loaded worker never receives this `env`:
   * `exec-worker.ts` builds a fresh one containing only `CTX`.
   */
  readonly LOADER?: {
    get(name: string | null, loader: () => unknown): Promise<unknown>;
    /**
     * The Dynamic Worker form Cloudflare Computer's runtime uses: it compiles
     * the module once and hands back a stub, so the backend owns the cache.
     */
    load?(code: {
      compatibilityDate: string;
      compatibilityFlags?: string[];
      limits?: { cpuMs?: number };
      mainModule: string;
      modules: Record<string, string | { js?: string }>;
      globalOutbound?: Fetcher | null;
    }): {
      getEntrypoint(
        name?: string,
        options?: { limits?: { cpuMs?: number } }
      ): unknown;
    };
  };

  /**
   * The only outbound a loaded `exec` worker may use, passed as its
   * `globalOutbound`. Unset means no internet at all (`null`), not the
   * runtime's default unfiltered outbound.
   *
   * It points back at this Worker's `/api/agent/egress`, so the proxy is the
   * one path and every host goes through `assertEgressUrl`.
   */
  readonly EGRESS?: Fetcher;

  /**
   * Shared secret for the egress proxy. The Durable Object derives a
   * per-conversation token from it (`egress-token.ts`) so the loaded worker
   * never holds the secret itself; the request path compares the header with
   * this value. Unset means the proxy answers `503` and `exec` has no network.
   */
  readonly AGENT_EGRESS_SECRET?: string;

  /**
   * One `ConversationWorkspace` per conversation, named
   * `ws:<userId>:<conversationId>` (see addressing.ts).
   *
   * Optional on purpose: the request path gates the file tools on
   * `Boolean(env.WORKSPACE)`, so a Worker deployed before the binding existed
   * degrades to the container-backed tools instead of refusing every prompt.
   */
  readonly WORKSPACE?: DurableObjectNamespace;
}

/**
 * The Worker's full binding set. `Env` is what `exports.cloudflare.ts` classes
 * are constructed with and what the Hono/Nitro request handler sees.
 */
export interface Env extends AgentSessionEnv {
  /** One AgentSession per user, addressed by `idFromName(userId)`. */
  readonly SESSION: DurableObjectNamespace;
  /** One Sandbox per conversation, named `<userId>:<conversationId>` (see addressing.ts). */
  readonly SANDBOX: DurableObjectNamespace;
  /**
   * The D1 binding. Only presence is inspected here (the health endpoint); the
   * request path reaches the database through `src/core/db`, which reads it from
   * the same `__CF_ENV__` channel.
   */
  readonly DB?: unknown;
}
