// Pure-function tests for the agent runtime.
//
// These cover the four places the last two rounds of bugs actually lived:
// tool-call shapes, entry mapping, the gateway URL rewrite, and the quota keying.
// No database, no Workers runtime — `node --test` with tsx, like the other tests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limitAgentRequest } from '@/server/agent/limits';

import { createSubagentTool } from '@/core/agent-runtime/tools/subagent';
import { toBindingUrl } from '@/core/agent-runtime/workers-ai-gateway';
import {
  applyFrame,
  emptyView,
  toTranscriptEntry,
} from '@/modules/agent/domain/frames';
import {
  checkConversationCap,
  MAX_LIVE_CONVERSATIONS,
} from '@/modules/agent/domain/limits';
import {
  maySpawnChild,
  SUBAGENT_ANSWER_MAX_CHARS,
  SUBAGENT_MAX_DEPTH,
  subtreeTokens,
  truncateAnswer,
} from '@/modules/agent/domain/subagent';

import {
  assertReadableUrl,
  toMarkdown,
} from '../src/core/agent-runtime/tools/fetch-url';

test('gateway URL rewrite keeps the provider segment and the query', () => {
  assert.equal(
    toBindingUrl(
      'https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/compat/chat/completions',
      'pi-durable'
    ),
    // Placeholders are filled by the caller before this point; the function
    // itself only cares about the structure.
    null
  );
  assert.equal(
    toBindingUrl(
      'https://gateway.ai.cloudflare.com/v1/acc/pi-durable/compat/chat/completions?x=1',
      'pi-durable'
    ),
    'https://workers-binding.ai/ai-gateway/gateways/pi-durable/compat/chat/completions?x=1'
  );
  assert.equal(
    toBindingUrl(
      'https://gateway.ai.cloudflare.com/v1/acc/pi-durable/workers-ai/v1/chat/completions',
      'pi-durable'
    ),
    'https://workers-binding.ai/ai-gateway/gateways/pi-durable/workers-ai/v1/chat/completions'
  );
});

test('gateway URL rewrite refuses anything else', () => {
  // A different gateway, a foreign host, and a short path must all be rejected
  // rather than sent to the public endpoint unauthenticated.
  assert.equal(
    toBindingUrl(
      'https://gateway.ai.cloudflare.com/v1/acc/other/compat',
      'pi-durable'
    ),
    null
  );
  assert.equal(
    toBindingUrl('https://example.com/v1/acc/pi-durable/compat', 'pi-durable'),
    null
  );
  assert.equal(toBindingUrl('not a url', 'pi-durable'), null);
});

test('an entry reads its text from the model messages, not from data.text', () => {
  const entry = toTranscriptEntry({
    kind: 'pi.user',
    model: [{ role: 'user', content: 'say hi', timestamp: 1_700_000_000_000 }],
  });
  assert.equal(entry.kind, 'user');
  assert.equal(entry.text, 'say hi');
  assert.equal(entry.timestamp, new Date(1_700_000_000_000).toISOString());
});

test('an assistant entry keeps its error, so a failure is not a blank bubble', () => {
  const entry = toTranscriptEntry({
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        content: [{ type: 'text', text: '' }],
        stopReason: 'error',
        errorMessage: 'Connection error.',
        timestamp: 1_700_000_000_000,
      },
    ],
  });
  assert.equal(entry.kind, 'assistant');
  assert.equal(entry.error, 'Connection error.');
});

test('text deltas append, and a whole-message change replaces', () => {
  // The real protocol: deltas arrive inside `message_update.payload.changes`.
  const delta = (text: string) =>
    ({
      type: 'message_update',
      payload: { changes: [{ type: 'text_delta', delta: text }] },
    }) as never;

  let view = applyFrame(
    { entries: [], live: '', liveThinking: '', running: false },
    {
      kind: 'batch',
      data: [delta('hel'), delta('lo')],
    } as never
  );
  assert.equal(view.live, 'hello');

  // Coarse providers get a whole `message` change instead; both must feed live,
  // or the typing indicator only appears for some providers.
  view = applyFrame(view, {
    kind: 'batch',
    data: [
      {
        type: 'message_update',
        payload: {
          changes: [
            {
              type: 'message',
              message: { content: [{ type: 'text', text: 'hello world' }] },
            },
          ],
        },
      },
    ],
  } as never);
  assert.equal(view.live, 'hello world');
});

test('a committed entry clears the live text and is not duplicated', () => {
  const frame = {
    kind: 'batch',
    data: [
      {
        type: 'message_end',
        payload: {
          entry: {
            kind: 'pi.assistant',
            model: [
              {
                role: 'assistant',
                content: [{ type: 'text', text: 'done' }],
                timestamp: 1_700_000_000_000,
              },
            ],
          },
        },
      },
    ],
  } as never;

  const once = applyFrame(
    { entries: [], live: 'done', liveThinking: '', running: false },
    frame
  );
  assert.equal(once.live, '');
  assert.equal(once.entries.length, 1);
  assert.equal(once.entries[0]?.kind, 'assistant');

  // A reconnect replays the tail, so the same commit arrives twice; it must not
  // grow a duplicate bubble.
  const twice = applyFrame(once, frame);
  assert.equal(twice.entries.length, 1);
});

test('the quota key is per user, not per cookie', () => {
  const makeRequest = (ip: string) =>
    new Request('http://local/api/agent/sessions/x/messages', {
      method: 'POST',
      headers: { 'cf-connecting-ip': ip, 'x-api-key': 'cookie-value' },
    });

  // Same user, different IP: the user bucket still applies.
  const first = limitAgentRequest(
    makeRequest('1.1.1.1'),
    'test-user',
    60_000,
    'user-a'
  );
  assert.equal(first, null);
  const second = limitAgentRequest(
    makeRequest('2.2.2.2'),
    'test-user',
    60_000,
    'user-a'
  );
  assert.equal(second?.status, 429);

  // A different user on the same IP is not blocked by that.
  const other = limitAgentRequest(
    makeRequest('1.1.1.1'),
    'test-user',
    60_000,
    'user-b'
  );
  assert.equal(other, null);

  // The IP bucket applies before auth, for the same prefix.
  const ipFirst = limitAgentRequest(makeRequest('9.9.9.9'), 'test-ip', 60_000);
  assert.equal(ipFirst, null);
  const ipSecond = limitAgentRequest(makeRequest('9.9.9.9'), 'test-ip', 60_000);
  assert.equal(ipSecond?.status, 429);
});

test('a denied claim answers 429 with retry-after, like the template limiter', async () => {
  const { quotaResponse } = await import('@/server/agent/limits');
  const response = quotaResponse(2);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '2');
  const body = (await response.json()) as { error: string };
  assert.equal(body.error, 'too_many_requests');

  // A fractional or zero wait still produces a positive header.
  assert.equal(quotaResponse(0.2).headers.get('retry-after'), '1');
});

test('an assistant entry carries its tool calls, with the id that pairs the result', () => {
  const entry = toTranscriptEntry({
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'On it.' },
          {
            type: 'toolCall',
            id: 'call-1',
            name: 'write',
            arguments: { path: 'a.txt', content: 'hi' },
          },
        ],
        timestamp: 1_700_000_000_000,
      },
    ],
  }) as { toolCalls?: Array<{ id: string; name: string }> };

  assert.deepEqual(
    entry.toolCalls?.map((call) => [call.id, call.name]),
    [['call-1', 'write']]
  );
});

test('a tool-result keeps the image the model saw, and a text result has none', () => {
  // A 1x1 PNG: what `read_image` returns in `data`, already base64.
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const withImage = toTranscriptEntry({
    kind: 'pi.tool-result',
    model: [
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'read_image',
        content: [
          { type: 'text', text: 'Image: blue.png (image/png)' },
          { type: 'image', data: png, mimeType: 'image/png' },
        ],
        isError: false,
        timestamp: 1_700_000_000_000,
      },
    ],
  }) as { result: string; images?: string[] };

  // The transcript needs a data URL it can put straight into `src`; the model's
  // raw base64 is not that.
  assert.deepEqual(withImage.images, [`data:image/png;base64,${png}`]);
  // The text block still reads as the result — the picture is additive.
  assert.equal(withImage.result, 'Image: blue.png (image/png)');

  const textOnly = toTranscriptEntry({
    kind: 'pi.tool-result',
    model: [
      {
        role: 'toolResult',
        toolCallId: 'call-2',
        toolName: 'bash',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: 1_700_000_001_000,
      },
    ],
  }) as { images?: string[] };

  // Absent, not an empty array: every ordinary tool result would otherwise carry
  // a key that means nothing.
  assert.equal('images' in textOnly, false);
});

test('the conversation cap refuses at the limit and allows below it', () => {
  assert.deepEqual(checkConversationCap(0), { allowed: true });
  assert.deepEqual(checkConversationCap(MAX_LIVE_CONVERSATIONS - 1), {
    allowed: true,
  });
  assert.deepEqual(checkConversationCap(MAX_LIVE_CONVERSATIONS), {
    allowed: false,
    limit: MAX_LIVE_CONVERSATIONS,
  });
});

test('an assistant entry carries the usage of the response', () => {
  const entry = toTranscriptEntry({
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'hi' }],
        usage: {
          input: 75,
          output: 14,
          cacheRead: 832,
          cacheWrite: 0,
          totalTokens: 921,
          cost: { total: 0.0000443 },
        },
        timestamp: 1_700_000_000_000,
      },
    ],
  }) as { usage?: { totalTokens: number; costUsd?: number } };

  assert.equal(entry.usage?.totalTokens, 921);
  assert.equal(entry.usage?.costUsd, 0.0000443);
});

test('reasoning and usage survive the projection onto an assistant entry', () => {
  const entry = toTranscriptEntry({
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'The user wants a count.' },
          { type: 'text', text: '1 2 3' },
        ],
        usage: { input: 10, output: 5, totalTokens: 15 },
        timestamp: 1_700_000_000_000,
      },
    ],
  }) as { thinking?: string; usage?: { totalTokens: number } };

  // Reasoning is kept apart from the answer, so the UI can fold it away.
  assert.equal(entry.thinking, 'The user wants a count.');
  assert.equal(entry.usage?.totalTokens, 15);
});

// ── fetch_url helpers ──────────────────────────────────────────────────────
// The browser itself is remote; what can be tested here is the contract around it.

test('fetch_url refuses anything that is not a public http(s) URL', () => {
  assert.ok(assertReadableUrl('https://example.com/page'));
  for (const bad of [
    'ftp://example.com/x',
    'file:///etc/passwd',
    'http://localhost:8787/',
    'http://127.0.0.1:3000/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'not a url',
  ]) {
    assert.throws(
      () => assertReadableUrl(bad),
      /URL|http|private|Not a URL/i,
      bad
    );
  }
});

test('fetch_url returns Markdown without scripts, and says when it truncated', () => {
  const html = `<html><head><style>body{color:red}</style><script>alert(1)</script></head>
    <body><h1>Report</h1><p>Brent closed at <strong>109.56</strong>.</p></body></html>`;
  const markdown = toMarkdown(html);
  assert.match(markdown, /^# Report/m);
  assert.match(markdown, /Brent closed at \*\*109\.56\*\*\./);
  assert.doesNotMatch(markdown, /alert\(1\)|color:red/);

  const truncated = toMarkdown('<p>' + 'x'.repeat(500) + '</p>', 100);
  assert.match(truncated, /\[truncated at 100 characters\]/);
});

test('reasoning streams into the live view instead of waiting for the commit', () => {
  const view = emptyView;
  const streamed = applyFrame(view, {
    kind: 'batch',
    data: [
      { type: 'run_start', payload: {} },
      {
        type: 'message_update',
        payload: {
          changes: [
            { type: 'thinking_delta', delta: 'Check the file first.' },
            { type: 'thinking_delta', delta: ' Then count.' },
          ],
        },
      },
    ],
  } as never);

  assert.equal(streamed.liveThinking, 'Check the file first. Then count.');
  assert.equal(streamed.live, '');

  const committed = applyFrame(streamed, {
    kind: 'batch',
    data: [
      {
        type: 'message_end',
        payload: {
          entry: {
            kind: 'pi.assistant',
            model: [
              { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
            ],
          },
        },
      },
    ],
  } as never);
  // The committed entry carries the thought; the live copy must not linger.
  assert.equal(committed.liveThinking, '');
});

test('a block that arrives whole streams before its message commits', () => {
  const view = applyFrame(emptyView, {
    kind: 'batch',
    data: [
      {
        type: 'message_update',
        payload: {
          changes: [
            {
              type: 'thinking_start',
              block: { type: 'thinking', thinking: 'Weigh 9.11 against 9.9.' },
            },
            {
              type: 'text_start',
              block: { type: 'text', text: 'No — 9.9 is larger.' },
            },
          ],
        },
      },
    ],
  } as never);

  // Both surfaces are populated while the turn is still running, which is what
  // the reader sees; waiting for `message_end` was the reported lag.
  assert.equal(view.liveThinking, 'Weigh 9.11 against 9.9.');
  assert.equal(view.live, 'No — 9.9 is larger.');
});

test('a tool that only prints an image still resolves a preview', async () => {
  const { previewUrlFor, rewriteImageSources } =
    await import('@/components/agent/binary');

  // The command names the file.
  assert.equal(
    previewUrlFor({
      args: JSON.stringify({ command: 'cat pic.png' }),
      sessionId: '7',
    }),
    '/api/agent/sessions/7/files?path=pic.png'
  );

  // The command does not, but its output does (`cat *.png`).
  assert.equal(
    previewUrlFor({
      args: JSON.stringify({ command: 'cat *.png' }),
      result: '\uFFFD\uFFFD\uFFFD file: logo.webp',
      sessionId: '7',
    }),
    '/api/agent/sessions/7/files?path=logo.webp'
  );

  // Nothing to point at: no preview, and the caller falls back to the note.
  assert.equal(
    previewUrlFor({ args: JSON.stringify({ command: 'ls' }), sessionId: '7' }),
    null
  );

  // An answer that references a workspace image gets the endpoint, not a 404.
  assert.equal(
    rewriteImageSources('<p><img src="pic.png" alt="x"></p>', '7'),
    '<p><img src="/api/agent/sessions/7/files?path=pic.png" alt="x"></p>'
  );
  // Absolute and data URLs are left alone.
  assert.equal(
    rewriteImageSources('<img src="https://x/y.png">', '7'),
    '<img src="https://x/y.png">'
  );
});

test("a child's tokens are added to the parent's, and a negative is not a credit", () => {
  // The parent spent 120 and its two children 30 and 50: the subtree is 200,
  // and that is the number the parent's watermark advances to.
  assert.equal(subtreeTokens(120, [30, 50]), 200);
  assert.equal(subtreeTokens(0, []), 0);
  // A truncated or malformed counter must not lower a bill (the ledger is not a
  // credit), and a non-finite one must not poison the total.
  assert.equal(subtreeTokens(100, [-40]), 100);
  assert.equal(subtreeTokens(100, [Number.NaN, Number.POSITIVE_INFINITY]), 100);
});

test('a subagent is not allowed to create a child', () => {
  // Depth 1: the user's conversation may delegate, its child may not.
  assert.equal(maySpawnChild(false), true);
  assert.equal(maySpawnChild(true), false);
  assert.equal(SUBAGENT_MAX_DEPTH, 1);
});

test('a long child answer is cut at the cap and says so', () => {
  const short = truncateAnswer('the answer');
  assert.deepEqual(short, { text: 'the answer', truncated: false });

  const long = truncateAnswer('x'.repeat(SUBAGENT_ANSWER_MAX_CHARS + 500));
  assert.equal(long.truncated, true);
  assert.ok(long.text.startsWith('x'.repeat(SUBAGENT_ANSWER_MAX_CHARS)));
  assert.ok(long.text.endsWith('[answer truncated at 8000 characters]'));
  // The notice is extra text, not part of the answer's budget.
  assert.equal(
    long.text.slice(0, long.text.indexOf('\n\n[answer truncated')),
    'x'.repeat(SUBAGENT_ANSWER_MAX_CHARS)
  );

  // The cap is counted in code points: half a surrogate pair is not text.
  const astral = truncateAnswer('🦀'.repeat(SUBAGENT_ANSWER_MAX_CHARS + 1));
  assert.equal(astral.truncated, true);
  assert.equal(
    astral.text.startsWith('🦀'.repeat(SUBAGENT_ANSWER_MAX_CHARS)),
    true
  );
});

// ── the subagent timeout ──────────────────────────────────────────────────
// The budget is a seam, and the test drives `execute` rather than the private
// `withTimeout`: the timeout rejection is caught there, the child is stopped,
// and the model gets an error result — none of which a helper test can see.

/** The tool's result, as much of it as these tests read. */
interface SubagentToolResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

interface SubagentToolUnderTest {
  execute(
    args: { task: string },
    api: unknown,
    context: unknown
  ): Promise<SubagentToolResult>;
}

/**
 * The parts of pi the tool touches: one parent, one child, and a `wait` the
 * test owns. `abort` is handed in so a test can count the cleanup.
 */
function subagentRun(wait: () => Promise<unknown>, abort: () => Promise<void>) {
  const docs = new Map<string, Record<string, unknown>>();
  const tx = {
    scanConversations: async () => ({ items: [], next: undefined }),
    createConversation: async () => ({ id: 'child-1' }),
    doc: async (_token: unknown, id: string) => {
      let state = docs.get(id);
      if (!state) {
        state = {};
        docs.set(id, state);
      }
      return state;
    },
    entry: async () => ({
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'child answer' }],
        },
      ],
    }),
  };

  const api = {
    conversationId: 'parent-1',
    taskId: 'task-1',
    commit: async (change: (tx: unknown) => unknown) => change(tx),
    conversation: async (id: string) => ({
      id,
      submit: async () => ({ wait }),
      abort,
    }),
  };

  return { api };
}

/** The tool at a test-sized budget; the production default is 120 000 ms. */
function subagentAt(timeoutMs: number): SubagentToolUnderTest {
  return createSubagentTool(
    { isSubagent: async () => false, adoptChild: async () => undefined },
    { timeoutMs }
  ) as unknown as SubagentToolUnderTest;
}

test(
  'a child that outlives its budget is stopped once, and the answer names the budget',
  { timeout: 5_000 },
  async () => {
    let aborts = 0;
    const run = subagentRun(
      () => new Promise(() => {}),
      async () => {
        aborts += 1;
      }
    );

    const out = await subagentAt(5).execute(
      { task: 'read the report' },
      run.api,
      {}
    );

    // The model is told, instead of the parent's run ending on a rejection.
    assert.equal(out.isError, true);
    // The child is not left running unattended.
    assert.equal(aborts, 1);
    const text = out.content?.[0]?.text ?? '';
    assert.match(text, /did not answer within 5 ms/);
  }
);

test('a child that answers in time wins, and is never aborted', async () => {
  let aborts = 0;
  const run = subagentRun(
    async () => ({ type: 'input', status: 'done', answer: 'a-1' }),
    async () => {
      aborts += 1;
    }
  );

  const out = await subagentAt(50).execute({ task: 'add one' }, run.api, {});

  assert.notEqual(out.isError, true);
  assert.equal(out.content?.[0]?.text, 'child answer');
  assert.equal(aborts, 0);
});

test('a child that throws is not reported as a timeout', async () => {
  let aborts = 0;
  const run = subagentRun(
    async () => {
      throw new Error('child exploded');
    },
    async () => {
      aborts += 1;
    }
  );

  // The parent's run fails with the child's error, as before; a timeout would
  // have resolved with `isError` and a message naming the budget.
  await assert.rejects(
    () => subagentAt(5).execute({ task: 'read the report' }, run.api, {}),
    { name: 'Error', message: 'child exploded' }
  );
  // The cleanup still runs once.
  assert.equal(aborts, 1);
});
