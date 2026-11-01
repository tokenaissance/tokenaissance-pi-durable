// The exec egress gateway, against a stubbed outbound fetch.
//
// `ExecEgressGateway` is a `WorkerEntrypoint` the platform constructs for
// `ctx.exports`, so it is reached here through its prototype with the two runtime
// pieces it reads: `ctx.props` (logging) and the deadline. That keeps the test on
// the real request path — policy, redirects, caps — without a Worker Loader.
//
// What only a deploy can prove is that the platform really hands this entrypoint
// every outbound request of the loaded worker; see docs/DEPLOY_AGENT.md §3d.
import { describe, expect, it } from 'vitest';

import { ExecEgressGateway } from '@/core/agent-runtime/egress-gateway';

const MB = 1024 * 1024;

/** The gateway as the platform would hold it, with a test-sized deadline. */
function gateway(timeoutMs = 10_000): ExecEgressGateway {
  const instance = Object.create(
    ExecEgressGateway.prototype
  ) as ExecEgressGateway;
  Object.defineProperty(instance, 'ctx', {
    value: { props: { conversationId: 'conversation-egress' } },
  });
  Object.defineProperty(instance, 'timeoutMs', { value: timeoutMs });
  return instance;
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

/** Replace the global fetch for one test and restore it even when it throws. */
async function withFetch<T>(
  stub: (url: string, init: RequestInit) => Promise<Response>,
  run: (calls: FetchCall[]) => Promise<T>
): Promise<T> {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return stub(url, init ?? {});
  }) as typeof fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

describe('the exec egress gateway', () => {
  it('forwards the request and returns the target body', async () => {
    const result = await withFetch(
      async () =>
        new Response('hello', {
          status: 201,
          headers: { 'content-type': 'text/plain' },
        }),
      async (calls) => {
        const response = await gateway().fetch(
          new Request('https://example.com/greet', {
            method: 'POST',
            body: 'payload',
            headers: { accept: 'text/plain' },
          })
        );
        return { response, calls };
      }
    );

    expect(result.response.status).toBe(201);
    expect(await result.response.text()).toBe('hello');
    expect(result.calls).toHaveLength(1);
    const [call] = result.calls;
    expect(call.url).toBe('https://example.com/greet');
    expect(call.init.method).toBe('POST');
    // A redirect is followed by hand so every hop is re-checked.
    expect(call.init.redirect).toBe('manual');
    expect(new Headers(call.init.headers).get('host')).toBeNull();
    expect(new TextDecoder().decode(call.init.body as Uint8Array)).toBe(
      'payload'
    );
    // The deadline signal is handed to the outbound fetch, body read included.
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('re-checks every redirect hop', async () => {
    const result = await withFetch(
      async (url) =>
        url.endsWith('/start')
          ? new Response(null, {
              status: 302,
              headers: { location: 'https://other.example/next' },
            })
          : new Response('moved', { status: 200 }),
      async (calls) => {
        const response = await gateway().fetch(
          new Request('https://example.com/start')
        );
        return { response, calls };
      }
    );

    expect(result.calls.map((call) => call.url)).toEqual([
      'https://example.com/start',
      'https://other.example/next',
    ]);
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toBe('moved');
  });

  it('refuses a redirect to a blocked host instead of following it', async () => {
    const result = await withFetch(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1/admin' },
        }),
      async (calls) => {
        const response = await gateway().fetch(
          new Request('https://example.com/start')
        );
        return { response, calls };
      }
    );

    expect(result.response.status).toBe(403);
    expect(await result.response.text()).toMatch(/egress blocked/);
    // The blocked hop was never requested.
    expect(result.calls).toHaveLength(1);
  });

  it('caps the response body at 1 MiB', async () => {
    const big = 'x'.repeat(MB + 1024);
    const result = await withFetch(
      async () => new Response(big, { status: 200 }),
      async () => {
        const response = await gateway().fetch(
          new Request('https://example.com/big')
        );
        const bytes = await response.arrayBuffer();
        return { response, bytes };
      }
    );

    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('x-egress-truncated')).toBe('true');
    expect(result.bytes.byteLength).toBe(MB);
  });

  it('gives up on a body that never arrives, instead of waiting forever', async () => {
    const deadlineMs = 60;
    const result = await withFetch(
      async (_url, init) => {
        // Headers arrive; the body then stalls. A real fetch errors the body
        // stream when its signal aborts, which is what this stub reproduces.
        const signal = init.signal as AbortSignal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'));
            signal.addEventListener('abort', () => {
              controller.error(new Error('egress timeout'));
            });
          },
        });
        return new Response(body, { status: 200 });
      },
      async () => {
        const startedAt = Date.now();
        const response = await gateway(deadlineMs).fetch(
          new Request('https://example.com/stall')
        );
        return {
          response,
          elapsed: Date.now() - startedAt,
          text: await response.text(),
        };
      }
    );

    // A refusal, not a hang: the parent object awaiting this call is released.
    expect(result.response.status).toBe(504);
    expect(result.text).toMatch(/egress timeout/);
    expect(result.elapsed).toBeLessThan(2_000);
  });

  it('refuses a request body over 1 MiB without calling the target', async () => {
    const result = await withFetch(
      async () => {
        throw new Error('the target must not be reached');
      },
      async (calls) => {
        const response = await gateway().fetch(
          new Request('https://example.com/upload', {
            method: 'POST',
            body: 'x'.repeat(MB + 1),
          })
        );
        return { response, calls, text: await response.text() };
      }
    );

    expect(result.response.status).toBe(413);
    expect(result.text).toMatch(/exceeds 1048576 bytes/);
    expect(result.calls).toHaveLength(0);
  });
});
