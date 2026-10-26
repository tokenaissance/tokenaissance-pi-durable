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
      /** e.g. 'none' | 'low' | 'high' | 'max' on models that reason by default. */
      reasoning_effort?: string;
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
  /**
   * Passed through to the model. Reasoning-capable models (DeepSeek V4.1 Flash
   * among them) reason at `high` by default, which makes a single dev-loop turn
   * take long enough that the local proxy can drop the connection; 'none' or
   * 'low' keeps iteration fast.
   */
  readonly AI_REASONING_EFFORT?: string;
}

const ZERO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
};

/**
 * Models that rejected OpenAI's native tool messages.
 *
 * Support is per model, not per provider: DeepSeek V4.1 Flash accepts
 * `tool_calls` / `role: "tool"`, while llama-3.3 fails the whole request with
 * "oneOf at '/' not met". Rather than guess from a model id, the native shape is
 * tried first and the model is remembered as text-only after it fails, so the
 * cost is one rejected request per model per isolate.
 */
const nativeToolRejected = new Set<string>();

/** Does this error look like the endpoint refusing the tool message shape? */
function isToolShapeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /oneOf at|"prompt"|tool_calls|tool_call_id|role: *tool|invalid.*message/i.test(
    message
  );
}

/** A chat message in the shape Workers AI accepts. */
type ChatMessage = {
  role: string;
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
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
function toChatMessages(
  context: TranscriptContext,
  native: boolean
): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of context.messages) {
    const content = (message as { content?: unknown }).content;
    const text = blocksToText(content);

    if (message.role === 'toolResult') {
      const name = (message as { toolName?: unknown }).toolName;
      const callId = (message as { toolCallId?: unknown }).toolCallId;
      if (native && typeof callId === 'string') {
        out.push({ role: 'tool', content: text, tool_call_id: callId });
        continue;
      }
      out.push({
        role: 'user',
        content: `[tool result${typeof name === 'string' ? `: ${name}` : ''}] ${text}`,
      });
      continue;
    }

    const calls = message.role === 'assistant' ? toolCallsOf(content) : [];
    if (calls.length && native) {
      out.push({
        role: 'assistant',
        content: text || null,
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      });
      continue;
    }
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
): Array<{ id: string; name: string; arguments: string }> {
  if (!Array.isArray(content)) return [];
  const calls: Array<{ id: string; name: string; arguments: string }> = [];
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
      id: typed.id ?? `call_${calls.length}`,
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

/**
 * Text carried by one streamed frame.
 *
 * Workers AI is not uniform here: older models stream `{"response": "..."}`
 * while newer OpenAI-compatible ones (DeepSeek V4.1 Flash among them) stream
 * `{"choices":[{"delta":{"content":"..."}}]}`. Reading only the first shape made
 * a modern model answer with an empty bubble and no error at all.
 */
function textOfChunk(chunk: unknown): string {
  if (!chunk || typeof chunk !== 'object') return '';
  const legacy = (chunk as { response?: unknown }).response;
  if (typeof legacy === 'string') return legacy;

  const choices = (chunk as { choices?: unknown }).choices;
  if (Array.isArray(choices)) {
    let text = '';
    for (const choice of choices) {
      const delta = (choice as { delta?: { content?: unknown } })?.delta;
      const content = delta?.content;
      if (typeof content === 'string') text += content;
      else if (Array.isArray(content)) {
        for (const block of content) {
          if (block && typeof block === 'object' && 'text' in block) {
            text += String((block as { text?: unknown }).text ?? '');
          }
        }
      }
    }
    return text;
  }
  return '';
}

/**
 * Tool calls in either shape.
 *
 * Workers AI returns `{name, arguments}` for some models and OpenAI's
 * `{id, type:"function", function:{name, arguments}}` for others. Reading only
 * the first produced an empty tool name — pi then reported
 * "Tool  is not available" twice and the model gave up.
 */
function normalizeCalls(
  raw: unknown
): NonNullable<WorkersAiResult['tool_calls']> {
  if (!Array.isArray(raw)) return [];
  const calls: NonNullable<WorkersAiResult['tool_calls']> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const outer = entry as {
      id?: unknown;
      name?: unknown;
      arguments?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    const name = outer.name ?? outer.function?.name;
    if (typeof name !== 'string' || !name) continue;
    const args = outer.arguments ?? outer.function?.arguments;
    calls.push({
      id: typeof outer.id === 'string' ? outer.id : undefined,
      name,
      arguments:
        typeof args === 'string' ? (safeJson(args) as never) : (args as never),
    });
  }
  return calls;
}

/** Text and tool calls of a non-streamed answer, in either shape. */
function answerOf(result: WorkersAiResult): {
  text: string;
  calls: NonNullable<WorkersAiResult['tool_calls']>;
} {
  if (typeof result.response === 'string' && result.response) {
    return { text: result.response, calls: normalizeCalls(result.tool_calls) };
  }
  const choices = (result as { choices?: unknown }).choices;
  if (Array.isArray(choices) && choices.length) {
    const message = (choices[0] as { message?: unknown }).message as
      | { content?: unknown; tool_calls?: unknown }
      | undefined;
    const content = message?.content;
    const text = typeof content === 'string' ? content : '';
    const calls = normalizeCalls(message?.tool_calls ?? result.tool_calls);
    return { text, calls };
  }
  return { text: '', calls: normalizeCalls(result.tool_calls) };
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
            const text = textOfChunk(JSON.parse(payload));
            if (text) yield text;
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
  options: SimpleStreamOptions | undefined,
  env: BindingEnv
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

    const tools = activeTools(context);

    /**
     * Run once and normalise the answer.
     *
     * `native` picks the transcript shape: OpenAI's native tool messages when
     * the model takes them, the text rendering when it does not.
     */
    const attempt = async (
      native: boolean
    ): Promise<{
      text: string;
      calls: NonNullable<WorkersAiResult['tool_calls']>;
      chunks: string[];
    }> => {
      const result = await binding.run(model.id, {
        messages: toChatMessages(context, native),
        ...(tools.length ? { tools } : {}),
        ...(env.AI_REASONING_EFFORT
          ? { reasoning_effort: env.AI_REASONING_EFFORT }
          : {}),
        stream: true,
      });

      // Duck-typed, not `instanceof`: the stream is created in the runtime's own
      // realm and never satisfies `instanceof ReadableStream` inside the Worker,
      // which silently sent every answer down the non-stream path.
      if (typeof (result as { getReader?: unknown }).getReader !== 'function') {
        const answer = answerOf(result as WorkersAiResult);
        return { text: answer.text, calls: answer.calls, chunks: [] };
      }

      const chunks: string[] = [];
      for await (const chunk of streamedText(
        result as ReadableStream<Uint8Array>
      )) {
        chunks.push(chunk);
      }
      return { text: chunks.join(''), calls: [], chunks };
    };

    try {
      // Native tool messages first. A model that refuses them is remembered, so
      // only the first request per model per isolate pays for the discovery.
      let answer: Awaited<ReturnType<typeof attempt>>;
      const wantsNative = !nativeToolRejected.has(model.id);
      try {
        answer = await attempt(wantsNative);
      } catch (error) {
        if (!wantsNative || !isToolShapeError(error)) throw error;
        nativeToolRejected.add(model.id);
        answer = await attempt(false);
      }

      let text = '';
      if (answer.chunks.length) {
        let started = false;
        for (const chunk of answer.chunks) {
          if (!started) {
            started = true;
            stream.push({
              type: 'text_start',
              contentIndex: 0,
              partial: messageFor(model, '', usage),
            });
          }
          text += chunk;
          stream.push({
            type: 'text_delta',
            contentIndex: 0,
            delta: chunk,
            partial: messageFor(model, text, usage),
          });
        }
      } else {
        text = answer.text;
        stream.push({ type: 'text_start', contentIndex: 0, partial });
        stream.push({
          type: 'text_delta',
          contentIndex: 0,
          delta: text,
          partial: messageFor(model, text, usage),
        });
      }
      stream.push({
        type: 'text_end',
        contentIndex: 0,
        content: text,
        partial: messageFor(model, text, usage),
      });

      // A streamed answer carries text only: Workers AI does not surface tool
      // calls on the stream. When tools are on offer and the stream produced no
      // text, ask once more without streaming so the model's tool calls come
      // back in the JSON body. Text answers keep the streaming path (and the
      // typewriter effect); tool turns cost one extra round-trip.
      let calls = answer.calls;
      if (!calls.length && tools.length && !text) {
        const retry = await binding.run(model.id, {
          messages: toChatMessages(context, !nativeToolRejected.has(model.id)),
          tools,
          ...(env.AI_REASONING_EFFORT
            ? { reasoning_effort: env.AI_REASONING_EFFORT }
            : {}),
        });
        if (
          typeof (retry as { getReader?: unknown }).getReader !== 'function'
        ) {
          calls = answerOf(retry as WorkersAiResult).calls;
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
      streamFromBinding(binding, model as Model<string>, context, options, env),
    streamSimple: (model, context, options) =>
      streamFromBinding(binding, model as Model<string>, context, options, env),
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
