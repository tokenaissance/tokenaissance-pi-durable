/**
 * AI Gateway through the binding — the official provider, zero credentials.
 *
 * Layer: Frameworks & Drivers.
 *
 * `cloudflare-ai-gateway` normally speaks HTTPS
 * (`gateway.ai.cloudflare.com/v1/{account}/{gateway}/…`), which needs a
 * Cloudflare API token even for a Worker in the gateway's own account. The
 * binding serves the same routes
 * (`workers-binding.ai/ai-gateway/gateways/{gateway}/{provider}/…`) with the
 * Worker's own identity.
 *
 * So this module keeps pi-ai's provider — its catalog and its
 * `openai-completions` / `anthropic-messages` / `openai-responses` adapters — and
 * replaces only the transport: the request URL is rewritten to the binding route
 * and handed to `env.AI.fetch`. No parsing is duplicated here; that was the
 * mistake the deleted hand-written providers made.
 *
 * The catalog is pi-ai's generated one. It gained
 * `workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017` in pi-ai 1.4.0 (56 models
 * at 1.1.0, 58 at 1.4.0), so no local model entry is needed — a temporary one
 * existed only while the dependency was pinned to 1.1.0.
 *
 * Auth: the provider's `cloudflareAIGatewayAuth()` resolves only when a key,
 * account and gateway are present. A credential store answers that with a
 * placeholder key and the real gateway name, which is what materialises the
 * `{CLOUDFLARE_GATEWAY_ID}` placeholder in the model's baseUrl. The account id is
 * unused on this route, so it is a constant.
 */

import {
  createModels,
  createProvider,
  type Models,
  type ProviderStreams,
} from '@earendil-works/pi-ai';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import {
  CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL,
  createAiBindingFetch,
  type AiBinding,
} from '@earendil-works/pi-ai/api/cloudflare-ai-binding';
import * as openAICompletions from '@earendil-works/pi-ai/api/openai-completions';
import * as openAIResponses from '@earendil-works/pi-ai/api/openai-responses';
import { CLOUDFLARE_AI_GATEWAY_MODELS } from '@earendil-works/pi-ai/providers/cloudflare-ai-gateway.models';

/** The `AI_PROVIDER` value that selects this route. */
export const GATEWAY_BINDING_FLAG = 'gateway-binding';

/** Account id placeholder: the binding channel carries identity, so it is unused. */
const BINDING_ACCOUNT = 'binding';

export interface KeylessGatewayEnv {
  readonly AI?: AiBinding;
  /** Optional reasoning effort forwarded to the provider (e.g. `medium`). */
  readonly AI_REASONING_EFFORT?: string;
  /** The gateway's name; it is a path segment on the binding route. */
  readonly CLOUDFLARE_GATEWAY_ID?: string;
}

/**
 * Rewrite a gateway HTTPS URL to the binding's passthrough URL.
 *
 * `https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/{provider}/…`
 * becomes
 * `https://workers-binding.ai/ai-gateway/gateways/{gateway}/{provider}/…`
 *
 * Returns null for anything that is not a gateway URL for this gateway, so the
 * caller can fail loudly instead of sending an unauthenticated request to the
 * public endpoint.
 */
export function toBindingUrl(raw: string, gateway: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hostname !== 'gateway.ai.cloudflare.com') return null;

  // /v1/{account}/{gateway}/{provider}/... — the gateway is the THIRD segment
  // (parts[0] is 'v1', parts[1] is the account id). Comparing parts[1] to the
  // gateway silently rejected every real URL.
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'v1' || parts[2] !== gateway || parts.length < 4)
    return null;

  const provider = parts[3];
  const rest = parts.slice(4).join('/');
  return `https://workers-binding.ai/ai-gateway/gateways/${gateway}/${provider}/${rest}${url.search}`;
}

/** Placeholders the official provider substitutes at request time. */
const ACCOUNT_PLACEHOLDER = '{CLOUDFLARE_ACCOUNT_ID}';
const GATEWAY_PLACEHOLDER = '{CLOUDFLARE_GATEWAY_ID}';

/**
 * The same placeholders as they appear on the wire.
 *
 * The OpenAI SDK builds the request URL by resolving the baseUrl, which
 * percent-encodes the braces: `%7BCLOUDFLARE_ACCOUNT_ID%7D`. Replacing only the
 * literal form never matched, every URL failed the rewrite check, and the run
 * surfaced as four "Connection error." cells with no clue why.
 */
const ACCOUNT_ENCODED = encodeURIComponent(ACCOUNT_PLACEHOLDER);
const GATEWAY_ENCODED = encodeURIComponent(GATEWAY_PLACEHOLDER);

/**
 * `Models` for this route.
 *
 * Built from pi-ai's own pieces rather than by wrapping its provider: the module
 * exposes no way to replace a provider's streams, and re-declaring the provider
 * from its catalog plus its three API adapters keeps every model and every
 * parser official. The only thing this file adds is the transport.
 */
export function createKeylessGatewayModels(env: KeylessGatewayEnv): Models {
  const binding = env.AI;
  if (!binding) {
    throw new Error(
      'AI_PROVIDER=gateway-binding needs an `ai` binding: add { "ai": { "binding": "AI" } } to wrangler.jsonc'
    );
  }
  const gateway = env.CLOUDFLARE_GATEWAY_ID;
  if (!gateway) {
    throw new Error(
      'AI_PROVIDER=gateway-binding needs CLOUDFLARE_GATEWAY_ID: the AI Gateway name'
    );
  }

  const bindingFetch = createAiBindingFetch(binding);

  const rewrittenFetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    // The catalog keeps placeholders in baseUrl; the official provider fills
    // them through cloudflareStreams, which we are replacing, so fill them here.
    const resolved = raw
      .replaceAll(ACCOUNT_PLACEHOLDER, BINDING_ACCOUNT)
      .replaceAll(ACCOUNT_ENCODED, BINDING_ACCOUNT)
      .replaceAll(GATEWAY_PLACEHOLDER, gateway)
      .replaceAll(GATEWAY_ENCODED, gateway);
    const target = toBindingUrl(resolved, gateway);
    if (!target) {
      // Not a gateway URL for this gateway: fail loudly rather than sending an
      // unauthenticated request to the public endpoint.
      return Promise.reject(
        new Error(`Not an AI Gateway URL for ${gateway}: ${resolved}`)
      );
    }
    if (typeof input === 'string' || input instanceof URL) {
      return bindingFetch(target, init);
    }
    return bindingFetch(new Request(target, input), init);
  };

  /** Binding calls are pre-authenticated; the adapters' placeholder auth must not leak. */
  // Forward a reasoning effort when the deployment asks for one. The adapter
  // sends it to the provider, which is what makes a reasoning model emit its
  // thinking content at all; without it the stream carries only the answer.
  const effort = env.AI_REASONING_EFFORT;

  const withTransport = (options: object | undefined) => ({
    ...options,
    ...(effort ? { reasoningEffort: effort as never } : {}),
    fetch: rewrittenFetch as never,
    headers: {
      ...((options as { headers?: Record<string, string | null> })?.headers ??
        {}),
      'cf-aig-authorization': `Bearer ${CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL}`,
      Authorization: null,
      'x-api-key': null,
    },
  });

  const wrap = (streams: ProviderStreams): ProviderStreams => ({
    stream: (model, context, options) =>
      streams.stream(model, context, withTransport(options) as never),
    streamSimple: (model, context, options) =>
      streams.streamSimple(model, context, withTransport(options) as never),
  });

  const models = createModels();
  models.setProvider(
    createProvider({
      id: 'cloudflare-ai-gateway',
      name: 'Cloudflare AI Gateway (binding)',
      auth: {
        apiKey: {
          name: 'AI Gateway via binding',
          resolve: async () => ({ auth: {} }),
        },
      },
      models: Object.values(CLOUDFLARE_AI_GATEWAY_MODELS),
      api: {
        'anthropic-messages': wrap(anthropicMessages),
        'openai-completions': wrap(openAICompletions),
        'openai-responses': wrap(openAIResponses),
      } as never,
    })
  );
  return models;
}
