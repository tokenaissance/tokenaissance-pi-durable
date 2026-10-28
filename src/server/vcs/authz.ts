import { envConfigs } from '@/config';

export class VcsError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = 'VcsError';
    this.status = status;
  }
}

export interface AuthzHealth {
  reachable: boolean;
  /** Whether vcs-authz has loaded its JWKS and issuer map. */
  configured: boolean;
  backend: string;
  latencyMs: number | null;
  detail?: string;
}

/**
 * Ask vcs-authz how it and lore are. A health check must report, not throw:
 * "the edge did not answer" is a valid answer to "is it alive".
 */
export async function authzHealth(): Promise<AuthzHealth> {
  const base = envConfigs.vcs_authz_url?.replace(/\/$/, '');
  if (!base)
    return {
      reachable: false,
      configured: false,
      backend: 'unknown',
      latencyMs: null,
      detail: 'VCS_AUTHZ_URL is not set',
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
      latencyMs: null,
      detail: (error as Error).message,
    };
  }
}
