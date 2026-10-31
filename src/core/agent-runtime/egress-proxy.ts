/**
 * The one door between model-written code and the internet.
 *
 * Layer: Frameworks & Drivers. `src/routes/api/agent/egress.ts` is a three-line
 * adapter over this function; everything testable lives here.
 *
 * Why a proxy at all: the loaded `exec` worker's `globalOutbound` is the
 * `EGRESS` service binding, which is this Worker. A service binding forwards
 * the request unchanged, so a bare `fetch('https://example.com')` from user code
 * would arrive here as a request for `/` — it could not become a policy decision.
 * Instead the loaded module ADDRESSES the proxy (`POST /api/agent/egress`) with
 * the target in the body. That is what makes `assertEgressUrl` the single check
 * for both `fetch_url` and `exec`, and what lets the proxy refuse a host the
 * loaded worker was never able to reach directly.
 *
 * The request is authenticated by a header, `x-agent-egress`:
 * - the deployment secret itself, for an in-Worker caller; or
 * - `v1.<conversation>.<HMAC>` minted by `egress-token.ts` for a loaded worker,
 *   so the deployment secret never enters a worker that runs user code.
 *
 * Fail closed, always: no `AGENT_EGRESS_SECRET` on the deployment is `503`
 * before anything else is read, a missing or wrong header is `403`, and a URL
 * the policy refuses is `403 { error: "blocked" }`. The proxy never follows a
 * redirect blindly: every hop's `Location` goes through `assertEgressUrl`.
 */
import { logAgent, logAgentError } from '@/server/agent/telemetry';

import { assertEgressUrl } from './egress';
import { timingSafeEqual, verifyEgressToken } from './egress-token';

/** The path the loaded worker posts to. Kept in one place with the worker. */
export const EGRESS_PROXY_PATH = '/api/agent/egress';

/** Absolute URL the loaded worker uses; a service binding ignores the host. */
export const EGRESS_PROXY_URL = `https://egress.internal${EGRESS_PROXY_PATH}`;

/** One call may take this long; user code cannot hold a request open longer. */
export const EGRESS_TIMEOUT_MS = 10_000;

/** How much of the target's response body one call may return. */
export const EGRESS_MAX_RESPONSE_BYTES = 1024 * 1024;

/** The request body itself is capped too: a proxy is not a file upload. */
export const EGRESS_MAX_REQUEST_BYTES = 1024 * 1024;

/** Redirects are followed, but only this many, and each hop is re-checked. */
export const EGRESS_MAX_REDIRECTS = 5;

const ALLOWED_METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);

/**
 * Headers that must not be forwarded to the target.
 *
 * - `x-agent-egress` is the proxy's own credential; forwarding it would hand
 *   the target a way back into the proxy.
 * - `cookie` is an ambient credential of the Worker's request, never the
 *   caller's: a proxy that forwards cookies is a confused deputy.
 * - The rest are hop-by-hop, or recomputed by the runtime.
 *
 * The caller's own `authorization` is deliberately kept: a model calling an API
 * with a token it was given is the normal case, and that token is explicit
 * input rather than something this Worker happened to be holding.
 */
const STRIPPED_REQUEST_HEADERS = new Set([
  'x-agent-egress',
  'host',
  'cookie',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'upgrade',
]);

/** Response headers that no longer describe the body we return. */
const STRIPPED_RESPONSE_HEADERS = new Set([
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'set-cookie',
]);

export interface EgressProxyOptions {
  /** `AGENT_EGRESS_SECRET`. Absent means the proxy answers `503` to everything. */
  readonly secret?: string;
  /** Injected in tests; production uses the global `fetch`. */
  readonly fetch?: typeof fetch;
}

interface EgressRequest {
  url?: unknown;
  method?: unknown;
  headers?: unknown;
  body?: unknown;
}

/** A refusal that carries its own status and short reason. */
function failure(status: number, error: string, reason?: string): Response {
  return Response.json(reason ? { error, reason } : { error }, {
    status,
    headers: { 'cache-control': 'no-store' },
  });
}

/** A short, non-secret description for a log line or a 403 body. */
function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 200);
}

/**
 * Serve one proxied request.
 *
 * The auth check comes before the body is read, so an unauthenticated caller
 * cannot even make the Worker allocate a body.
 */
export async function handleEgressProxy(
  request: Request,
  options: EgressProxyOptions = {}
): Promise<Response> {
  const secret = options.secret;
  if (!secret) {
    return failure(
      503,
      'unavailable',
      'AGENT_EGRESS_SECRET is not configured on this deployment'
    );
  }

  const presented = request.headers.get('x-agent-egress') ?? '';
  const authorized =
    timingSafeEqual(presented, secret) ||
    (await verifyEgressToken(secret, presented));
  if (!authorized) {
    logAgent('agent.egress_forbidden');
    return failure(403, 'forbidden');
  }

  const payload = (await request
    .json()
    .catch(() => null)) as EgressRequest | null;
  if (!payload || typeof payload.url !== 'string') {
    return failure(400, 'invalid', '`url` is required');
  }

  const method = String(payload.method ?? 'GET').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    return failure(400, 'invalid', `method ${method} is not allowed`);
  }

  let target: URL;
  try {
    target = assertEgressUrl(payload.url);
  } catch (error) {
    const reason = reasonOf(error);
    logAgent('agent.egress_blocked', { reason });
    return failure(403, 'blocked', reason);
  }

  let body: string | undefined;
  if (method !== 'GET' && method !== 'HEAD' && payload.body !== undefined) {
    if (typeof payload.body !== 'string') {
      return failure(400, 'invalid', '`body` must be a string');
    }
    if (payload.body.length > EGRESS_MAX_REQUEST_BYTES) {
      return failure(413, 'invalid', '`body` is larger than 1 MiB');
    }
    body = payload.body;
  }

  const headers = forwardedHeaders(payload.headers);
  const doFetch = options.fetch ?? fetch;

  let current = target;
  for (let hop = 0; hop <= EGRESS_MAX_REDIRECTS; hop++) {
    let response: Response;
    try {
      response = await doFetch(current.toString(), {
        method,
        headers,
        body,
        // Not the default: a redirect is followed by hand so every Location is
        // checked by `assertEgressUrl` before it is requested.
        redirect: 'manual',
        signal: AbortSignal.timeout(EGRESS_TIMEOUT_MS),
      });
    } catch (error) {
      logAgentError('agent.egress_fetch_failed', error, {
        host: current.hostname,
      });
      return failure(502, 'fetch_failed', reasonOf(error));
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location) {
        let next: URL;
        try {
          next = assertEgressUrl(new URL(location, current).toString());
        } catch (error) {
          const reason = reasonOf(error);
          logAgent('agent.egress_blocked', {
            reason,
            redirect: true,
            host: current.hostname,
          });
          return failure(403, 'blocked', reason);
        }
        current = next;
        continue;
      }
    }

    const { text, truncated } = await readCapped(
      response,
      EGRESS_MAX_RESPONSE_BYTES
    );
    return Response.json(
      {
        status: response.status,
        headers: responseHeaders(response.headers),
        body: text,
        ...(truncated ? { truncated: true } : {}),
      },
      { headers: { 'cache-control': 'no-store' } }
    );
  }

  return failure(502, 'fetch_failed', 'too many redirects');
}

/** The caller's headers, minus the ones this proxy must not pass on. */
function forwardedHeaders(raw: unknown): Headers {
  const headers = new Headers();
  if (!raw || typeof raw !== 'object') return headers;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = name.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(key)) continue;
    if (typeof value !== 'string') continue;
    try {
      headers.set(name, value);
    } catch {
      // An illegal header name or value is the caller's problem, not a reason
      // to fail the whole request.
    }
  }
  return headers;
}

/** The target's headers, minus the ones that describe a body we did not send. */
function responseHeaders(raw: Headers): Record<string, string> {
  const headers: Record<string, string> = {};
  raw.forEach((value, name) => {
    if (STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) return;
    headers[name] = value;
  });
  return headers;
}

/**
 * Read at most `max` bytes of a response.
 *
 * `response.text()` would buffer whatever the target sends; a 2 GiB body from a
 * URL the model picked is exactly the request this cap exists for. Cancelling
 * the reader when the cap is hit also stops the transfer.
 */
async function readCapped(
  response: Response,
  max: number
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: '', truncated: false };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;

    if (total + value.byteLength > max) {
      chunks.push(value.subarray(0, max - total));
      total = max;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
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
  return { text: new TextDecoder().decode(bytes), truncated };
}
