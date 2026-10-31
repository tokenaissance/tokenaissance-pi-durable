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

export interface ExecEgressProps {
  conversationId?: string;
}

export class ExecEgressGateway extends WorkerEntrypoint<
  Record<string, unknown>,
  ExecEgressProps
> {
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
    const body =
      method === 'GET' || method === 'HEAD' ? undefined : await request.text();
    const headers = new Headers(request.headers);
    headers.delete('host');

    let current = first;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      // `AbortSignal.timeout()` hangs here: the timer it creates does not fire
      // while this entrypoint is the loaded worker's outbound gateway, and the
      // fetch then never settles. An explicit controller clears reliably.
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error('egress timeout')),
        TIMEOUT_MS
      );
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
        logAgentError('agent.egress_fetch_failed', error, {
          host: current.hostname,
        });
        return new Response(
          `egress failed ${current}: ${error instanceof Error ? error.message : String(error)}`,
          { status: 502 }
        );
      } finally {
        clearTimeout(timer);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (location) {
          current = assertEgressUrl(new URL(location, current).toString());
          continue;
        }
      }

      return this.capped(response);
    }

    return new Response('egress failed: too many redirects', { status: 502 });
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
