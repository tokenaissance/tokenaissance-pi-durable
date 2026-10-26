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
