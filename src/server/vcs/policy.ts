import { envConfigs } from '@/config';

/**
 * The scopes this resource understands, advertised in the protected-resource
 * metadata and checked by the MCP tools. They are the lore data-plane scopes,
 * not an RBAC permission code: the user plane is OAuth-only.
 */
export const VCS_SCOPES = {
  /** Read repositories through the data plane. */
  read: 'lore:read',
  /** Write repositories through the data plane (implies read). */
  write: 'lore:write',
} as const;

export type VcsScope = (typeof VCS_SCOPES)[keyof typeof VCS_SCOPES];

export const SUPPORTED_SCOPES: VcsScope[] = [VCS_SCOPES.read, VCS_SCOPES.write];

/** The origin clients call; every URL in a challenge is built from it. */
export function issuerOf(request: Request): string {
  const configured = envConfigs.app_url?.replace(/\/$/, '');
  return configured || new URL(request.url).origin;
}

/**
 * RFC 9728 metadata.
 *
 * This resource is served by the same Worker that is its OAuth authorization
 * server, so `authorization_servers` names that issuer and a client can discover
 * `/oauth/authorize` and `/oauth/token` from there. Admin credentials (agent
 * keys, sessions) never reach this resource.
 */
export function protectedResourceMetadata(issuer: string) {
  return {
    resource: issuer,
    authorization_servers: [issuer],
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
