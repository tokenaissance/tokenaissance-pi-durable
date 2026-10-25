/**
 * Model access for pi.
 *
 * Layer: Frameworks & Drivers.
 *
 * pi-ai resolves provider credentials through an `AuthContext.env(name)` hook,
 * so a Worker passes its bindings in instead of reading `process.env`. We
 * register one provider (Cloudflare Workers AI) and let the session store the
 * model reference; `PiHarness` re-resolves it against these `Models` on every
 * request.
 */

import {
  createModels,
  type AuthContext,
  type Models,
} from '@earendil-works/pi-ai';
import { cloudflareWorkersAIProvider } from '@earendil-works/pi-ai/providers/cloudflare-workers-ai';

import type { AgentSessionEnv } from './env';

/** Fallback when `AI_MODEL` is unset. Any id in the provider's catalog works. */
export const DEFAULT_MODEL_ID = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

export const MODEL_PROVIDER_ID = 'cloudflare-workers-ai';

export interface ModelRef {
  readonly provider: string;
  readonly id: string;
}

/**
 * Bindings-backed auth: pi asks for a variable name, we answer from `Env`.
 * `fileExists` is always false — a Worker has no filesystem for credentials.
 */
export function createAuthContext(env: AgentSessionEnv): AuthContext {
  return {
    async env(name: string) {
      const value = (env as Record<string, unknown>)[name];
      return typeof value === 'string' ? value : undefined;
    },
    async fileExists() {
      return false;
    },
  };
}

/**
 * The `Models` pi runs generation against. Cheap: it registers a provider and
 * a credential resolver, and opens no connection.
 */
export function createWorkerModels(env: AgentSessionEnv): Models {
  const models = createModels({ authContext: createAuthContext(env) });
  models.setProvider(cloudflareWorkersAIProvider());
  return models;
}

/** The model a new session starts with (DESIGN.md §4.1 `defaults.model`). */
export function defaultModel(env: AgentSessionEnv): ModelRef {
  return { provider: MODEL_PROVIDER_ID, id: env.AI_MODEL ?? DEFAULT_MODEL_ID };
}
