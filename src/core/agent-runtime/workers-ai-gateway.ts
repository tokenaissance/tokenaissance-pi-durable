/**
 * Workers AI through **AI Gateway**, over the binding — no API token.
 *
 * Layer: Frameworks & Drivers.
 *
 * The gateway's HTTPS route (`gateway.ai.cloudflare.com/v1/{account}/{gateway}/…`)
 * needs a Cloudflare API token even for a Worker in the gateway's own account.
 * The binding has a passthrough that serves the same routes
 * (`workers-binding.ai/ai-gateway/gateways/{gateway}/{provider}/…`) with the
 * Worker's identity, so the gateway's caching, retries, logging and model routing
 * are available without storing a credential anywhere.
 *
 * This is also a big simplification: pi-ai's `openai-completions` adapter owns
 * the parsing (delta shapes, tool_calls, usage), so the hand-written stream
 * normalisation in `workers-ai-binding.ts` is not needed on this route.
 */

import {
  createModels,
  createProvider,
  type Models,
  type ProviderStreams,
} from '@earendil-works/pi-ai';
import {
  CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL,
  createAiBindingFetch,
  type AiBinding,
} from '@earendil-works/pi-ai/api/cloudflare-ai-binding';
import {
  stream,
  streamSimple,
} from '@earendil-works/pi-ai/api/openai-completions';

/** Provider id registered with pi. */
export const GATEWAY_PROVIDER_ID = 'cloudflare-ai-gateway-binding';

/** The `AI_PROVIDER` value that selects this route. */
export const GATEWAY_PROVIDER_FLAG = 'gateway';

/** Fallback model, same default as the direct binding route. */
export const GATEWAY_DEFAULT_MODEL_ID =
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

interface GatewayEnv {
  readonly AI?: AiBinding;
  /** The gateway's name (not its id): it is the path segment in the route. */
  readonly CLOUDFLARE_GATEWAY_ID?: string;
  readonly AI_MODEL?: string;
}

/**
 * The binding route pi-ai documents for gateway passthrough. No account id: the
 * binding channel carries identity.
 */
export function gatewayBaseUrl(gateway: string): string {
  return `https://workers-binding.ai/ai-gateway/gateways/${gateway}/workers-ai`;
}

/**
 * `Models` routed through the gateway over the binding.
 *
 * Throws rather than returning undefined: both missing pieces are configuration
 * errors, and a silent fallback would surface later as an unexplained empty
 * answer.
 */
export function createGatewayBindingModels(env: GatewayEnv): Models {
  const binding = env.AI;
  if (!binding) {
    throw new Error(
      'AI_PROVIDER=gateway needs an `ai` binding: add { "ai": { "binding": "AI" } } to wrangler.jsonc'
    );
  }
  const gateway = env.CLOUDFLARE_GATEWAY_ID;
  if (!gateway) {
    throw new Error(
      'AI_PROVIDER=gateway needs CLOUDFLARE_GATEWAY_ID: the AI Gateway name, used as the route segment'
    );
  }

  const modelId = env.AI_MODEL ?? GATEWAY_DEFAULT_MODEL_ID;
  const provider = GATEWAY_PROVIDER_ID;
  const api = 'openai-completions' as const;

  // Binding calls are pre-authenticated, so the adapters' placeholder auth must
  // not reach the gateway: it would be treated as a BYOK key. The sentinel header
  // satisfies pi's "auth resolved" check and is stripped by the gateway.
  const transport = (options: object | undefined) => ({
    ...options,
    fetch: createAiBindingFetch(binding),
    headers: {
      ...((options as { headers?: Record<string, string | null> })?.headers ??
        {}),
      'cf-aig-authorization': `Bearer ${CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL}`,
      Authorization: null,
      'x-api-key': null,
    },
  });

  const streams: ProviderStreams = {
    stream: (model, context, options) =>
      stream(model as never, context, transport(options) as never),
    streamSimple: (model, context, options) =>
      streamSimple(model as never, context, transport(options) as never),
  };

  const models = createModels();
  models.setProvider(
    createProvider({
      id: provider,
      name: 'Workers AI via AI Gateway (binding)',
      auth: {
        apiKey: {
          name: 'AI Gateway via binding',
          resolve: async () => ({ auth: {} }),
        },
      },
      models: [
        {
          id: modelId,
          name: modelId,
          api,
          provider,
          baseUrl: gatewayBaseUrl(gateway),
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 16_384,
        },
      ],
      api: streams,
    })
  );
  return models;
}
