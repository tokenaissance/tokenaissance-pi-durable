/**
 * OAuth domain types for the user-facing lore access plane.
 *
 * These are plain data. No framework, D1 or crypto import belongs here: the
 * use cases depend on these shapes and on the ports, never on an adapter.
 */

export type GrantType =
  | 'authorization_code'
  | 'refresh_token'
  | 'client_credentials'
  | 'urn:ietf:params:oauth:grant-type:device_code'
  | 'urn:ietf:params:oauth:grant-type:token-exchange';

export type Audience = 'mcp' | 'lore-service';

export interface OAuthClient {
  id: string;
  clientId: string;
  name: string;
  redirectUris: string[];
  grantTypes: string[];
  scopes: string[];
  public: boolean;
  clientSecretHash: string | null;
  serviceAccountId: string | null;
}

export interface AuthorizationCode {
  id: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  audience: Audience;
  expiresAt: number;
}

export interface RefreshTokenRecord {
  id: string;
  clientId: string;
  userId: string;
  scope: string;
  audience: Audience;
  env: string;
  expiresAt: number;
  revokedAt: number | null;
}

export interface DeviceCodeRecord {
  id: string;
  clientId: string;
  userId: string | null;
  userCode: string;
  scope: string;
  audience: Audience;
  status: 'pending' | 'approved' | 'denied' | 'consumed';
  expiresAt: number;
  lastPolledAt?: number | null;
  pollInterval?: number;
}

export interface TokenClaims {
  iss: string;
  aud: string;
  sub: string;
  azp: string;
  scope?: string;
  act?: { sub: string };
  permissions?: string[];
  root_domains?: string[];
  env: string;
  iat: number;
  exp: number;
  jti: string;
}

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
    description?: string
  ) {
    super(description || code);
    this.name = 'OAuthError';
  }
}

export function splitScopes(value: string | null | undefined): string[] {
  return [
    ...new Set(
      (value || '')
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];
}

export function scopesAllowed(
  requested: string[],
  clientScopes: string[]
): boolean {
  return requested.every(
    (scope) => clientScopes.includes(scope) || clientScopes.includes('*')
  );
}
