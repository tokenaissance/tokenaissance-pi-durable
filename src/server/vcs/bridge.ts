import { envConfigs } from '@/config';

/**
 * One call to the in-cluster bridge. The bridge owns no user auth: the edge has
 * already authenticated the caller, and passes who it was plus a request id so
 * one client request leaves one line here and one line in the pod log.
 */
export class VcsError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = 'VcsError';
    this.status = status;
  }
}

export interface BridgeCallContext {
  requestId: string;
  actorId: string;
}

export async function callBridge<T>(
  op: string,
  args: Record<string, unknown>,
  ctx: BridgeCallContext
): Promise<T> {
  const base = envConfigs.vcs_bridge_url?.replace(/\/$/, '');
  const token = envConfigs.vcs_bridge_token;
  if (!base) throw new VcsError('VCS bridge is not configured', 503);
  if (!token) throw new VcsError('VCS bridge token is not configured', 503);

  let response: Response;
  try {
    response = await fetch(`${base}/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-request-id': ctx.requestId,
        'x-client-id': ctx.actorId,
      },
      body: JSON.stringify({ op, args }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new VcsError(`bridge unreachable: ${(error as Error).message}`);
  }

  const body = (await response.json().catch(() => null)) as
    | { ok: true; data: T }
    | { ok: false; error: string }
    | null;
  if (!response.ok || !body || !('ok' in body) || !body.ok) {
    const message =
      body && 'error' in body
        ? body.error
        : `bridge answered ${response.status}`;
    throw new VcsError(message, response.status >= 500 ? 502 : response.status);
  }
  return body.data;
}

export interface BridgeHealth {
  reachable: boolean;
  /** Whether the bridge can trade a credential at all (CLI + VCS URL). */
  configured: boolean;
  backend: string;
  latencyMs: number | null;
  detail?: string;
}

/**
 * Ask the bridge how it and the backend are. A health check must report, not
 * throw: "the bridge did not answer" is a valid answer to "is it alive".
 */
export async function bridgeHealth(): Promise<BridgeHealth> {
  const base = envConfigs.vcs_bridge_url?.replace(/\/$/, '');
  if (!base)
    return {
      reachable: false,
      configured: false,
      backend: 'unknown',
      latencyMs: null,
      detail: 'VCS_BRIDGE_URL is not set',
    };
  const startedAt = Date.now();
  try {
    const response = await fetch(`${base}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      configured?: boolean;
      backend?: { state?: string; detail?: string };
    };
    return {
      reachable: true,
      configured: body.configured === true,
      backend: body.backend?.state ?? 'unknown',
      latencyMs: Date.now() - startedAt,
      ...(body.backend?.detail ? { detail: body.backend.detail } : {}),
    };
  } catch (error) {
    return {
      reachable: false,
      configured: false,
      backend: 'unknown',
      latencyMs: Date.now() - startedAt,
      detail:
        (error as Error).name === 'TimeoutError'
          ? 'timeout'
          : String((error as Error).message),
    };
  }
}
