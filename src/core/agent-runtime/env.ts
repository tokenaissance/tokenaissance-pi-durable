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
   * - `bound` — Workers AI through the `AI` binding; needs no API key at all
   * - `faux`   — pi-ai's deterministic provider, for verification without a model
   * - unset    — Cloudflare Workers AI over REST (CLOUDFLARE_API_KEY + ACCOUNT_ID)
   */
  readonly AI_PROVIDER?: string;

  /**
   * The AI Gateway's name, required when `AI_PROVIDER=gateway`. The gateway is
   * reached over the `ai` binding, so no API token is involved.
   */
  readonly CLOUDFLARE_GATEWAY_ID?: string;

  /** The `ai` binding, required when `AI_PROVIDER=bound` or `gateway`. */
  readonly AI?: import('./workers-ai-binding').WorkersAiBinding;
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
