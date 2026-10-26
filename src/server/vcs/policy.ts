import { envConfigs } from '@/config';

/**
 * The authorities this endpoint understands. They double as the RBAC
 * permission codes (`vcs.read` …) and as the OAuth scopes advertised in the
 * protected-resource metadata, so there is one vocabulary instead of two.
 */
export const VCS_SCOPES = {
  read: 'vcs.read',
  write: 'vcs.write',
  token: 'vcs.token',
} as const;

export type VcsScope = (typeof VCS_SCOPES)[keyof typeof VCS_SCOPES];

export const SUPPORTED_SCOPES: VcsScope[] = [
  VCS_SCOPES.read,
  VCS_SCOPES.write,
  VCS_SCOPES.token,
];

/** The origin clients call; every URL in a challenge is built from it. */
export function issuerOf(request: Request): string {
  const configured = envConfigs.app_url?.replace(/\/$/, '');
  return configured || new URL(request.url).origin;
}

/** Where tokens for this resource are issued (the IdP, not this Worker). */
export function authorizationServerOf(): string {
  return (
    envConfigs.vcs_authorization_server?.replace(/\/$/, '') ||
    envConfigs.vcs_idp_token_endpoint?.replace(/\/token$/, '') ||
    ''
  );
}

/**
 * RFC 9728 metadata. `authorization_servers` points at the IdP: this Worker is
 * the resource server, and deliberately not a second token issuer.
 */
export function protectedResourceMetadata(issuer: string) {
  const authorizationServers = [authorizationServerOf()].filter(Boolean);
  return {
    resource: issuer,
    ...(authorizationServers.length
      ? { authorization_servers: authorizationServers }
      : {}),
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
