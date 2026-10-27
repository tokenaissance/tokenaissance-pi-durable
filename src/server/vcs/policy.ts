import { envConfigs } from '@/config';

/**
 * The authorities this endpoint understands. They double as the RBAC
 * permission codes (`vcs.auth`) and as the OAuth scopes advertised in the
 * protected-resource metadata, so there is one vocabulary instead of two.
 */
export const VCS_SCOPES = {
  /** The only authority this resource serves: authenticate and hand out a credential. */
  auth: 'vcs.auth',
} as const;

export type VcsScope = (typeof VCS_SCOPES)[keyof typeof VCS_SCOPES];

export const SUPPORTED_SCOPES: VcsScope[] = [VCS_SCOPES.auth];

/** The origin clients call; every URL in a challenge is built from it. */
export function issuerOf(request: Request): string {
  const configured = envConfigs.app_url?.replace(/\/$/, '');
  return configured || new URL(request.url).origin;
}

/**
 * RFC 9728 metadata.
 *
 * No `authorization_servers`: there is no OAuth authorization server for this
 * resource. Callers authenticate with an agent key this application issued, and
 * the VCS credential is obtained server-side by the bridge — naming the VCS
 * here would send a client to an issuer that has never heard of our keys.
 */
export function protectedResourceMetadata(issuer: string) {
  return {
    resource: issuer,
    scopes_supported: SUPPORTED_SCOPES,
    bearer_methods_supported: ['header'],
  };
}

/** 401: no usable credential. Points at the metadata document. */
export function challengeMissingToken(issuer: string): string {
  return `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"`;
}

/** 403: the credential is fine but lacks an authority (MCP step-up). */
export function challengeInsufficientScope(
  issuer: string,
  scope: string
): string {
  return `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${issuer}/.well-known/oauth-protected-resource"`;
}
