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
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AuthContext,
  type FauxResponseStep,
  type Models,
} from '@earendil-works/pi-ai';
import { cloudflareWorkersAIProvider } from '@earendil-works/pi-ai/providers/cloudflare-workers-ai';

import type { AgentSessionEnv } from './env';
import {
  BINDING_DEFAULT_MODEL_ID,
  BINDING_PROVIDER_FLAG,
  BINDING_PROVIDER_ID,
  createBindingModels,
} from './workers-ai-binding';
import {
  createGatewayBindingModels,
  GATEWAY_DEFAULT_MODEL_ID,
  GATEWAY_PROVIDER_FLAG,
  GATEWAY_PROVIDER_ID,
} from './workers-ai-gateway';

/** Fallback when `AI_MODEL` is unset. Any id in the provider's catalog works. */
export const DEFAULT_MODEL_ID = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

export const MODEL_PROVIDER_ID = 'cloudflare-workers-ai';

/**
 * The deterministic provider used when `AI_PROVIDER=faux`.
 *
 * It exists so the whole loop — generation, a tool intent, the sandbox, the
 * tool result, the follow-up generation — can be exercised on a machine with no
 * model credentials. It is never selected unless the operator asks for it.
 */
export const FAUX_PROVIDER_ID = 'faux';
export const FAUX_MODEL_ID = 'faux-deterministic';

/** Marker file the faux script reads to prove the sandbox round-trip. */
const FAUX_PROBE_PATH = 'probe.txt';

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

  if (env.AI_PROVIDER === GATEWAY_PROVIDER_FLAG) {
    // AI Gateway over the binding: caching, retries, logs and routing without a
    // stored token. Throws with a specific message when misconfigured.
    return createGatewayBindingModels(
      env as unknown as Parameters<typeof createGatewayBindingModels>[0]
    );
  }

  if (env.AI_PROVIDER === BINDING_PROVIDER_FLAG) {
    const binding = createBindingModels(env);
    if (!binding) {
      // Fail loudly: without the binding there is no credential either, so a
      // silent fallback would surface later as an unexplained empty answer.
      throw new Error(
        'AI_PROVIDER=bound needs an `ai` binding: add { "ai": { "binding": "AI" } } to wrangler.jsonc'
      );
    }
    return binding;
  }

  if (env.AI_PROVIDER === FAUX_PROVIDER_ID) {
    const faux = fauxProvider({
      provider: FAUX_PROVIDER_ID,
      models: [{ id: FAUX_MODEL_ID, name: 'Faux deterministic model' }],
    });
    // A queued factory is consumed by the generation that calls it, so it
    // re-arms itself before answering — otherwise a second generation (the one
    // after a tool round) finds an empty queue and fails with
    // "No more faux responses queued".
    const script: FauxResponseStep = (context) => {
      faux.appendResponses([script]);
      // One step per tool round, driven by how many results have come back:
      // write → read → edit → bash → answer. This exercises all four tools and
      // the ExecutionEnv paths behind them without a model credential.
      const rounds = context.messages.filter(
        (message) => message.role === 'toolResult'
      ).length;

      switch (rounds) {
        case 0:
          return fauxAssistantMessage(
            fauxToolCall('write', {
              path: FAUX_PROBE_PATH,
              content: 'line one\nline two\n',
            }),
            { stopReason: 'toolUse' }
          );
        case 1:
          return fauxAssistantMessage(
            fauxToolCall('read', { path: FAUX_PROBE_PATH }),
            { stopReason: 'toolUse' }
          );
        case 2:
          return fauxAssistantMessage(
            fauxToolCall('edit', {
              path: FAUX_PROBE_PATH,
              edits: [{ oldText: 'line two', newText: 'line two (edited)' }],
            }),
            { stopReason: 'toolUse' }
          );
        case 3:
          return fauxAssistantMessage(
            fauxToolCall('bash', { command: `cat ${FAUX_PROBE_PATH}` }),
            { stopReason: 'toolUse' }
          );
        default:
          return fauxAssistantMessage('faux: all four tools round-tripped');
      }
    };
    faux.setResponses([script]);
    models.setProvider(faux.provider);
    return models;
  }

  models.setProvider(cloudflareWorkersAIProvider());
  return models;
}

/** The model a new session starts with (DESIGN.md §4.1 `defaults.model`). */
export function defaultModel(env: AgentSessionEnv): ModelRef {
  if (env.AI_PROVIDER === FAUX_PROVIDER_ID) {
    return { provider: FAUX_PROVIDER_ID, id: FAUX_MODEL_ID };
  }
  if (env.AI_PROVIDER === GATEWAY_PROVIDER_FLAG) {
    return {
      provider: GATEWAY_PROVIDER_ID,
      id: env.AI_MODEL ?? GATEWAY_DEFAULT_MODEL_ID,
    };
  }
  if (env.AI_PROVIDER === BINDING_PROVIDER_FLAG) {
    return {
      provider: BINDING_PROVIDER_ID,
      id: env.AI_MODEL ?? BINDING_DEFAULT_MODEL_ID,
    };
  }
  return { provider: MODEL_PROVIDER_ID, id: env.AI_MODEL ?? DEFAULT_MODEL_ID };
}
