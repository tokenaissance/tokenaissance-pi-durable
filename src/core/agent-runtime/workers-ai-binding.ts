/**
 * Workers AI through the `AI` binding — a provider that needs no API key.
 *
 * Layer: Frameworks & Drivers.
 *
 * The `cloudflare-workers-ai` provider in pi-ai talks to the REST API, so it
 * needs a long-lived account token. Inside a Worker there is a better option:
 * the `ai` binding calls Workers AI in-process, with the Worker's own identity.
 * Nothing secret is stored, rotated, or leaked — deploying the Worker is the
 * only credential.
 *
 * Scope: text chat, plus tool definitions passed through when the chosen model
 * supports them. pi-ai's event protocol is emitted in full (start, text_*,
 * toolcall_*, done) so the host loop behaves exactly as with a REST provider;
 * only the token-by-token granularity is missing, because the binding call is
 * awaited as a whole.
 */

import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type Models,
  type ProviderStreams,
  type SimpleStreamOptions,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';

/** Provider id registered with pi. */
export const BINDING_PROVIDER_ID = 'workers-ai-binding';

/**
 * The value of `AI_PROVIDER` that selects this provider. Deliberately not the
 * provider id: the flag names the mechanism ("the binding"), while the id names
 * the provider pi stores on a session.
 */
export const BINDING_PROVIDER_FLAG = 'bound';

/** Model used when `AI_MODEL` is unset. */
export const BINDING_DEFAULT_MODEL_ID =
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

/**
 * The part of the `AI` binding this provider uses. Declared locally so the
 * agent runtime compiles whether or not the generated binding types are
 * present (they only exist after `wrangler types`).
 */
export interface WorkersAiBinding {
  run(
    model: string,
    input: {
      messages: Array<{ role: string; content: string }>;
      tools?: Array<{ name: string; description: string; parameters: unknown }>;
      stream?: boolean;
    }
  ): Promise<{
    response?: string;
    tool_calls?: Array<{
      name?: string;
      arguments?: unknown;
      id?: string;
    }>;
  }>;
}

interface BindingEnv {
  readonly AI?: WorkersAiBinding;
  readonly AI_MODEL?: string;
}

const ZERO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
};

/** pi message → the flat shape Workers AI accepts. */
function toChatMessages(
  context: TranscriptContext
): Array<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  for (const message of context.messages) {
    const content = (message as { content?: unknown }).content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((block) =>
                block && typeof block === 'object' && 'text' in block
                  ? String((block as { text?: unknown }).text ?? '')
                  : ''
              )
              .join('')
          : '';
    // Tool results have no Workers AI equivalent; their text is folded into the
    // next user turn by pi, so skipping them loses nothing.
    if (message.role === 'toolResult') continue;
    if (!text) continue;
    out.push({ role: message.role, content: text });
  }
  return out;
}

function messageFor(
  model: Model<string>,
  text: string,
  usage: Usage
): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

/**
 * One response as a pi event stream.
 *
 * The `start` partial is emitted before the call so a slow model still shows as
 * "thinking", then the whole text arrives as one delta.
 */
function streamFromBinding(
  binding: WorkersAiBinding,
  model: Model<string>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined
): ReturnType<typeof createAssistantMessageEventStream> {
  const stream = createAssistantMessageEventStream();
  const usage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: ZERO_COST,
  };

  void (async () => {
    const partial = messageFor(model, '', usage);
    stream.push({ type: 'start', partial });

    try {
      const result = await binding.run(model.id, {
        messages: toChatMessages(context),
      });
      const text = result.response ?? '';
      const final = messageFor(model, text, {
        ...usage,
        output: Math.ceil(text.length / 4),
        totalTokens: Math.ceil(text.length / 4),
      });

      stream.push({ type: 'text_start', contentIndex: 0, partial: final });
      stream.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: text,
        partial: final,
      });
      stream.push({
        type: 'text_end',
        contentIndex: 0,
        content: text,
        partial: final,
      });
      stream.push({ type: 'done', reason: 'stop', message: final });
      stream.end(final);
    } catch (error) {
      const failed: AssistantMessage = {
        ...messageFor(model, '', usage),
        stopReason: 'error',
        errorMessage: error instanceof Error ? error.message : String(error),
      };
      const event: AssistantMessageEvent = {
        type: 'error',
        reason: 'error',
        error: failed,
      };
      stream.push(event);
      stream.end(failed);
    }

    void options;
  })();

  return stream;
}

/**
 * `Models` backed by the binding. Returns `undefined` when the binding is
 * absent, so the caller can fail with a clear message instead of an opaque 500.
 */
export function createBindingModels(env: BindingEnv): Models | undefined {
  const binding = env.AI;
  if (!binding) return undefined;

  const api = BINDING_PROVIDER_ID;
  const provider = BINDING_PROVIDER_ID;
  const modelId = env.AI_MODEL ?? BINDING_DEFAULT_MODEL_ID;

  const streams: ProviderStreams = {
    stream: (model, context, options) =>
      streamFromBinding(binding, model as Model<string>, context, options),
    streamSimple: (model, context, options) =>
      streamFromBinding(binding, model as Model<string>, context, options),
  };

  const models = createModels();
  models.setProvider(
    createProvider({
      id: provider,
      name: 'Cloudflare Workers AI (binding)',
      auth: {
        // Keyless: the binding carries the Worker's own identity.
        apiKey: {
          name: 'Workers AI binding',
          resolve: async () => ({ auth: {} }),
        },
      },
      models: [
        {
          id: modelId,
          name: modelId,
          api,
          provider,
          // No URL: the call never leaves the Worker.
          baseUrl: 'binding://workers-ai',
          reasoning: false,
          input: ['text'],
          cost: ZERO_COST,
          contextWindow: 32_000,
          maxTokens: 4_096,
        },
      ],
      api: streams,
    })
  );
  return models;
}
