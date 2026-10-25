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
   * `faux` swaps in pi-ai's deterministic provider so the generation + tool
   * loop can be verified without model credentials. Anything else (or unset)
   * uses Cloudflare Workers AI.
   */
  readonly AI_PROVIDER?: string;
}

/**
 * The Worker's full binding set. `Env` is what `exports.cloudflare.ts` classes
 * are constructed with and what the Hono/Nitro request handler sees.
 */
export interface Env extends AgentSessionEnv {
  /** One AgentSession per user, addressed by `idFromName(userId)`. */
  readonly SESSION: DurableObjectNamespace;
  /** One Sandbox per user, addressed by `idFromName(userId)`. */
  readonly SANDBOX: DurableObjectNamespace;
}
