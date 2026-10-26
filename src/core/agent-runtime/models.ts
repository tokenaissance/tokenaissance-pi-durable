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
import { cloudflareAIGatewayProvider } from '@earendil-works/pi-ai/providers/cloudflare-ai-gateway';
import { cloudflareWorkersAIProvider } from '@earendil-works/pi-ai/providers/cloudflare-workers-ai';

import type { AgentSessionEnv } from './env';
import {
  createKeylessGatewayModels,
  GATEWAY_BINDING_FLAG,
} from './workers-ai-gateway';

/**
 * The official AI Gateway provider id. Its model ids are `<provider>/<model>`,
 * e.g. `workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast`.
 */
export const AI_GATEWAY_PROVIDER_ID = 'cloudflare-ai-gateway';

/** The `AI_PROVIDER` value that selects the official gateway provider. */
export const GATEWAY_PROVIDER_FLAG = 'gateway';

/**
 * Default model on the gateway.
 *
 * Gateway ids are `<provider>/<model>` and must exist in pi-ai's generated
 * catalog (verified against it: 56 entries, this one included). That is why the
 * newest Workers AI releases cannot be used here until the catalog is
 * regenerated — `@cf/deepseek-ai/deepseek-v4.1-flash-1017` is not in it, while
 * the `deepseek-v4-flash-0731` entry is. Both DeepSeek entries report a
 * 1,048,576-token context and the `openai-completions` API.
 */
export const GATEWAY_DEFAULT_MODEL_ID =
  'workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017';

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

  if (env.AI_PROVIDER === GATEWAY_PROVIDER_FLAG) {
    // pi-ai's own AI Gateway provider: every API family it knows, plus the
    // gateway's caching, retries, logging and model routing. Credentials come
    // from CLOUDFLARE_API_KEY / CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_GATEWAY_ID
    // through the same AuthContext the REST provider uses.
    models.setProvider(cloudflareAIGatewayProvider());
    return models;
  }

  if (env.AI_PROVIDER === GATEWAY_BINDING_FLAG) {
    // Fail here, with an actionable message, rather than inside the first
    // generation: a deployment that forgot the binding would otherwise surface
    // as a generic "Connection error." in a chat bubble.
    if (typeof env.AI?.fetch !== 'function') {
      throw new Error(
        'AI_PROVIDER=gateway-binding needs the Workers AI binding (env.AI.fetch). ' +
          'Add { "ai": { "binding": "AI" } } to wrangler.jsonc and redeploy; ' +
          'local dev does not prove the edge supports it.'
      );
    }
    // Same gateway provider and catalog, with the binding as transport: the
    // gateway's features without a stored token.
    return createKeylessGatewayModels(env);
  }

  models.setProvider(cloudflareWorkersAIProvider());
  return models;
}

/** The model a new session starts with (DESIGN.md §4.1 `defaults.model`). */
export function defaultModel(env: AgentSessionEnv): ModelRef {
  if (env.AI_PROVIDER === FAUX_PROVIDER_ID) {
    return { provider: FAUX_PROVIDER_ID, id: FAUX_MODEL_ID };
  }
  if (
    env.AI_PROVIDER === GATEWAY_PROVIDER_FLAG ||
    env.AI_PROVIDER === GATEWAY_BINDING_FLAG
  ) {
    return {
      provider: AI_GATEWAY_PROVIDER_ID,
      id: env.AI_MODEL ?? GATEWAY_DEFAULT_MODEL_ID,
    };
  }
  return { provider: MODEL_PROVIDER_ID, id: env.AI_MODEL ?? DEFAULT_MODEL_ID };
}
