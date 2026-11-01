import { logAgent, logAgentError } from '@/server/agent/telemetry';
import { WorkerEntrypoint } from 'cloudflare:workers';

import { assertEgressUrl } from './egress';

/**
 * The Dynamic Worker's outbound gateway.
 *
 * This is the Cloudflare-documented shape for egress control: the loader passes
 * `ctx.exports.ExecEgressGateway({ props })` as `globalOutbound`, and every
 * `fetch()` the loaded worker makes arrives here with its **original URL**.
 * That is why there is no JSON envelope and no token: the platform hands us the
 * request, and the loaded worker never holds a credential.
 *
 * A service binding to this same Worker cannot do this job — the response body
 * never reaches the loaded worker while the parent object awaits its RPC — so
 * this class is exported for `ctx.exports`, not bound in `wrangler.jsonc`.
 */

const MAX_REDIRECTS = 4;
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** The request side of the same rule: this gateway is not a file upload. */
const MAX_REQUEST_BYTES = 1024 * 1024;

/** A request body over the cap, refused before a byte leaves this Worker. */
class BodyTooLarge extends Error {}

export interface ExecEgressProps {
  conversationId?: string;
}

export class ExecEgressGateway extends WorkerEntrypoint<
  Record<string, unknown>,
  ExecEgressProps
> {
  /**
   * The deadline for one proxied call: headers, redirects and body together.
   *
   * A field rather than the module constant only so a test can hold this code to
   * a short deadline instead of waiting out ten seconds.
   */
  protected readonly timeoutMs = TIMEOUT_MS;

  async fetch(request: Request): Promise<Response> {
    let target: URL;
    try {
      target = assertEgressUrl(request.url);
      return await this.forward(request, target);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logAgent('agent.egress_blocked', {
        conversationId: this.ctx.props?.conversationId,
        reason,
      });
      return new Response(`egress blocked ${request.url}: ${reason}`, {
        status: 403,
      });
    }
  }

  private async forward(request: Request, first: URL): Promise<Response> {
    const method = request.method.toUpperCase();
    const headers = new Headers(request.headers);
    headers.delete('host');

    // One controller and one timer for the whole call. Clearing the timer when
    // the headers arrived (the old shape) let a target that sends headers and
    // then stalls pin this entrypoint — and the parent object awaiting it —
    // forever. The deadline therefore has to outlive the body read.
    //
    // `AbortSignal.timeout()` hangs here: the timer it creates does not fire
    // while this entrypoint is the loaded worker's outbound gateway, and the
    // fetch then never settles. An explicit controller clears reliably.
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('egress timeout')),
      this.timeoutMs
    );

    let current = first;
    try {
      let body: Uint8Array<ArrayBuffer> | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        try {
          body = await readCappedBody(request);
        } catch (error) {
          if (!(error instanceof BodyTooLarge)) throw error;
          logAgent('agent.egress_body_refused', {
            conversationId: this.ctx.props?.conversationId,
            bytes: MAX_REQUEST_BYTES,
          });
          return new Response(
            `egress refused: request body exceeds ${MAX_REQUEST_BYTES} bytes`,
            { status: 413 }
          );
        }
      }

      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        let response: Response;
        try {
          response = await fetch(current.toString(), {
            method,
            headers,
            body,
            redirect: 'manual',
            signal: controller.signal,
          });
        } catch (error) {
          if (controller.signal.aborted) return this.timedOut(current);
          logAgentError('agent.egress_fetch_failed', error, {
            host: current.hostname,
          });
          return new Response(
            `egress failed ${current}: ${error instanceof Error ? error.message : String(error)}`,
            { status: 502 }
          );
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (location) {
            // Every hop is re-checked; a refusal throws out to `fetch`, which
            // answers 403 exactly as it does for a blocked first hop.
            current = assertEgressUrl(new URL(location, current).toString());
            continue;
          }
        }

        try {
          return await this.capped(response);
        } catch (error) {
          // The deadline fired while the body was still arriving: answer now
          // rather than leaving the read (and this entrypoint) pending.
          if (controller.signal.aborted) return this.timedOut(current);
          throw error;
        }
      }

      return new Response('egress failed: too many redirects', { status: 502 });
    } finally {
      clearTimeout(timer);
    }
  }

  /** The deadline's answer: a refusal the loaded worker can see and report. */
  private timedOut(url: URL): Response {
    logAgent('agent.egress_timeout', {
      conversationId: this.ctx.props?.conversationId,
      host: url.hostname,
    });
    return new Response(
      `egress timeout ${url}: no answer within the deadline`,
      { status: 504 }
    );
  }

  /** Re-emit the response with a bounded body, keeping status and headers. */
  private async capped(response: Response): Promise<Response> {
    const reader = response.body?.getReader();
    if (!reader) return new Response('', { status: response.status });
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const room = MAX_RESPONSE_BYTES - total;
      if (value.byteLength > room) {
        chunks.push(value.slice(0, room));
        total = MAX_RESPONSE_BYTES;
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
    const headers = new Headers(response.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    if (truncated) headers.set('x-egress-truncated', 'true');
    return new Response(new Blob(chunks as BlobPart[]), {
      status: response.status,
      headers,
    });
  }
}

/**
 * Buffer a request body, refusing above the cap.
 *
 * `request.text()` reads whatever the loaded worker sent, so a POST of any size
 * was copied into this Worker's memory. This stops one byte past the cap and
 * cancels the stream; the caller turns the throw into a `413`.
 */
async function readCappedBody(
  request: Request
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const stream = request.body;
  if (!stream) return undefined;

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    if (total + value.byteLength > MAX_REQUEST_BYTES) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLarge(`request body exceeds ${MAX_REQUEST_BYTES} bytes`);
    }
    chunks.push(value);
    total += value.byteLength;
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
