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
  type JsonObject,
  type Model,
  type Models,
  type ProviderStreams,
  type SimpleStreamOptions,
  type TextContent,
  type ToolCall,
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
      messages: ChatMessage[];
      tools?: Array<{ name: string; description: string; parameters: unknown }>;
      stream?: boolean;
    }
  ): Promise<WorkersAiResult | ReadableStream<Uint8Array>>;
}

/** Non-streaming answer shape (and the stream's fallback). */
export interface WorkersAiResult {
  response?: string;
  tool_calls?: Array<{
    name?: string;
    arguments?: unknown;
    id?: string;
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

/** A chat message in the shape Workers AI accepts. */
type ChatMessage = {
  role: string;
  content: string | null;
};

/**
 * pi transcript → Workers AI messages, with tool state made visible.
 *
 * Two constraints shaped this:
 *
 * 1. Dropping tool state is fatal. An earlier version kept only text blocks, so
 *    an assistant turn that was a bare toolCall produced no text (dropped) and
 *    every toolResult was dropped too. The model then received `[system, user]`
 *    on every round: identical input, identical call, seventeen times. That loop
 *    looked like a weak model and was entirely this function.
 * 2. Not every Workers AI model accepts OpenAI's `tool_calls`/`role: "tool"`
 *    message fields — llama-3.3 rejects the body outright with
 *    "oneOf at '/' not met ... required properties at '/' are 'prompt'".
 *
 * So tool state is rendered as text: the assistant turn records which tool it
 * called, and the result comes back as a user turn. Native function calling
 * stays in the *request* (the `tools` array, which is what makes a model emit
 * `tool_calls`); only replaying it as structured messages is avoided.
 */
function toChatMessages(context: TranscriptContext): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of context.messages) {
    const content = (message as { content?: unknown }).content;
    const text = blocksToText(content);

    if (message.role === 'toolResult') {
      const name = (message as { toolName?: unknown }).toolName;
      out.push({
        role: 'user',
        content: `[tool result${typeof name === 'string' ? `: ${name}` : ''}] ${text}`,
      });
      continue;
    }

    const calls = message.role === 'assistant' ? toolCallsOf(content) : [];
    if (calls.length) {
      const rendered = calls
        .map((call) => `${call.name}(${call.arguments})`)
        .join(', ');
      out.push({
        role: 'assistant',
        content: `${
          text
            ? `${text}
`
            : ''
        }[called ${rendered}]`,
      });
      continue;
    }

    if (!text) continue;
    out.push({ role: message.role, content: text });
  }
  return out;
}

/** Text of a message's content: a string, or its text blocks joined. */
function blocksToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) =>
      block && typeof block === 'object' && 'text' in block
        ? String((block as { text?: unknown }).text ?? '')
        : ''
    )
    .join('');
}

/** The toolCall blocks in one assistant turn, as name/arguments pairs. */
function toolCallsOf(
  content: unknown
): Array<{ name: string; arguments: string }> {
  if (!Array.isArray(content)) return [];
  const calls: Array<{ name: string; arguments: string }> = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const typed = block as {
      type?: string;
      id?: string;
      name?: string;
      arguments?: unknown;
    };
    if (typed.type !== 'toolCall' || !typed.name) continue;
    calls.push({
      name: typed.name,
      arguments: JSON.stringify(typed.arguments ?? {}),
    });
  }
  return calls;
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

/** The tools declared so far: pi replays them through system messages. */
function activeTools(
  context: TranscriptContext
): Array<{ name: string; description: string; parameters: unknown }> {
  const byName = new Map<
    string,
    { name: string; description: string; parameters: unknown }
  >();
  for (const message of context.messages) {
    const system = message as {
      role?: string;
      toolsAdded?: Array<{
        name: string;
        description: string;
        parameters: unknown;
      }>;
      toolsRemoved?: Array<{ name: string }>;
    };
    if (system.role !== 'system') continue;
    for (const tool of system.toolsAdded ?? []) byName.set(tool.name, tool);
    for (const gone of system.toolsRemoved ?? []) byName.delete(gone.name);
  }
  return [...byName.values()];
}

/**
 * Read the binding's SSE chunks and yield text as it arrives.
 *
 * Workers AI streams `data: {"response":"…"}` lines for chat models. Anything
 * that is not JSON is ignored, so a provider preamble cannot break the parse.
 */
async function* streamedText(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (payload && payload !== '[DONE]') {
          try {
            const chunk = JSON.parse(payload) as { response?: unknown };
            if (typeof chunk.response === 'string' && chunk.response) {
              yield chunk.response;
            }
          } catch {
            // Not a JSON frame: skip it rather than losing the stream.
          }
        }
      }
      newline = buffer.indexOf('\n');
    }
  }
}

/**
 * One response as a pi event stream.
 *
 * Text streams token by token when the binding returns a stream, so the client's
 * `live` text grows while the model is still talking. Tool calls cannot stream
 * (the arguments are only meaningful once complete), so they are emitted as a
 * single toolcall_start/delta/end triple after the response resolves.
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
      const tools = activeTools(context);
      const result = await binding.run(model.id, {
        messages: toChatMessages(context),
        ...(tools.length ? { tools } : {}),
        stream: true,
      });

      let text = '';
      // Duck-typed, not `instanceof`: the stream the binding returns is created
      // in the runtime's own realm and does not satisfy `instanceof
      // ReadableStream` inside the Worker, which silently sent every streamed
      // answer down the non-stream path (empty text, no error).
      const isStream =
        typeof (result as { getReader?: unknown }).getReader === 'function';
      if (isStream) {
        const blocks: Array<{ type: 'text'; text: string }> = [];
        let started = false;
        for await (const chunk of streamedText(
          result as ReadableStream<Uint8Array>
        )) {
          if (!started) {
            started = true;
            stream.push({
              type: 'text_start',
              contentIndex: 0,
              partial: messageFor(model, '', usage),
            });
          }
          text += chunk;
          blocks[0] = { type: 'text', text };
          stream.push({
            type: 'text_delta',
            contentIndex: 0,
            delta: chunk,
            partial: messageFor(model, text, usage),
          });
        }
        stream.push({
          type: 'text_end',
          contentIndex: 0,
          content: text,
          partial: messageFor(model, text, usage),
        });
      } else {
        text = (result as WorkersAiResult).response ?? '';
        stream.push({ type: 'text_start', contentIndex: 0, partial });
        stream.push({
          type: 'text_delta',
          contentIndex: 0,
          delta: text,
          partial: messageFor(model, text, usage),
        });
        stream.push({
          type: 'text_end',
          contentIndex: 0,
          content: text,
          partial: messageFor(model, text, usage),
        });
      }

      // A streamed answer carries text only: Workers AI does not surface tool
      // calls on the stream. When tools are on offer and the stream produced no
      // text, ask once more without streaming so the model's tool calls come
      // back in the JSON body. Text answers keep the streaming path (and the
      // typewriter effect); tool turns cost one extra round-trip.
      let calls = isStream
        ? []
        : ((result as WorkersAiResult).tool_calls ?? []);
      if (!calls.length && tools.length && !text) {
        const retry = await binding.run(model.id, {
          messages: toChatMessages(context),
          tools,
        });
        if (
          !(typeof (retry as { getReader?: unknown }).getReader === 'function')
        ) {
          calls = (retry as WorkersAiResult).tool_calls ?? [];
        }
      }

      const outputTokens = Math.ceil(text.length / 4);

      const content: Array<TextContent | ToolCall> = [];
      if (text) content.push({ type: 'text', text });
      for (const [index, call] of calls.entries()) {
        const block: ToolCall = {
          type: 'toolCall',
          id: call.id ?? `call_${Date.now()}_${index}`,
          name: call.name ?? '',
          arguments: (typeof call.arguments === 'string'
            ? safeJson(call.arguments)
            : (call.arguments ?? {})) as JsonObject,
        };
        content.push(block);
        const withBlock: AssistantMessage = {
          role: 'assistant',
          content: [...content],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { ...usage, output: outputTokens, totalTokens: outputTokens },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        };
        stream.push({
          type: 'toolcall_start',
          contentIndex: index,
          partial: withBlock,
        });
        stream.push({
          type: 'toolcall_end',
          contentIndex: index,
          toolCall: block,
          partial: withBlock,
        });
      }

      const stopReason = calls.length ? 'toolUse' : 'stop';
      const final: AssistantMessage = {
        role: 'assistant',
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { ...usage, output: outputTokens, totalTokens: outputTokens },
        stopReason,
        timestamp: Date.now(),
      };

      stream.push({ type: 'done', reason: stopReason, message: final });
      stream.end(final);
    } catch (error) {
      const failed: AssistantMessage = {
        ...messageFor(model, '', usage),
        stopReason: 'error',
        errorMessage: error instanceof Error ? error.message : String(error),
      };
      stream.push({ type: 'error', reason: 'error', error: failed });
      stream.end(failed);
    }

    void options;
  })();

  return stream;
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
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
