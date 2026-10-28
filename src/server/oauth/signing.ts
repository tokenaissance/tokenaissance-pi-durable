import {
  vcsEnvironment,
  vcsIssuer,
  vcsOwnJwks,
  vcsRootDomains,
} from '@/server/vcs/auth';

import { envConfigs } from '@/config';

import { OAuthError, type Audience, type TokenClaims } from './domain';

interface RsaJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

const b64url = (value: string | Uint8Array) =>
  Buffer.from(value).toString('base64url');

const fromB64url = (value: string) =>
  Buffer.from(value, 'base64url').toString('utf8');

const asNumber = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

function privateJwk(): RsaJwk | null {
  const raw = envConfigs.vcs_jwt_private_jwk;
  if (!raw) return null;
  try {
    const jwk = JSON.parse(raw) as RsaJwk;
    return jwk?.kty === 'RSA' && jwk.d ? jwk : null;
  } catch {
    return null;
  }
}

let signingKey: Promise<{ jwk: RsaJwk; key: CryptoKey } | null> | null = null;

function loadSigningKey() {
  signingKey ??= (async () => {
    const jwk = privateJwk();
    if (!jwk) return null;
    const key = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign']
    );
    return { jwk, key };
  })().catch(() => null);
  return signingKey;
}

/** The issuer this deployment signs; the same value lore discovers. */
export function oauthIssuer(): string {
  return vcsIssuer();
}

export function oauthEnvironment(): string {
  return vcsEnvironment();
}

/** Scope → lore permissions: `lore:read` is read, `lore:write` is read+write. */
export function permissionsForScope(scope: string): string[] {
  const out = new Set<string>();
  for (const entry of scope.split(/\s+/)) {
    if (entry === 'lore:read') out.add('read');
    if (entry === 'lore:write') {
      out.add('read');
      out.add('write');
    }
    // Legacy VCS permission code: the user plane's pre-OAuth equivalent.
    if (entry === 'vcs.auth') {
      out.add('read');
      out.add('write');
    }
  }
  return [...out];
}

function tokenTtlSeconds(override?: number): number {
  return Math.max(
    60,
    override ?? asNumber(envConfigs.vcs_jwt_ttl_seconds, 300)
  );
}

async function sign(claims: TokenClaims): Promise<string> {
  const loaded = await loadSigningKey();
  const issuer = oauthIssuer();
  if (!loaded || !issuer)
    throw new OAuthError(
      'server_error',
      503,
      'token signing is not configured'
    );
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    kid: loaded.jwk.kid ?? 'vcs-1',
  };
  const payload = { ...claims, iss: issuer };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    loaded.key,
    new TextEncoder().encode(input)
  );
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

export interface AccessTokenInput {
  sub: string;
  azp: string;
  scope: string;
  aud?: Audience;
  ttlSeconds?: number;
  act?: { sub: string };
}

/** A short-lived user/service token for the MCP resource (`aud=mcp`). */
export async function signAccessToken(input: AccessTokenInput): Promise<{
  token: string;
  expiresAt: number;
  claims: TokenClaims;
}> {
  const now = Math.floor(Date.now() / 1000);
  const claims: TokenClaims = {
    iss: oauthIssuer(),
    aud: input.aud ?? 'mcp',
    sub: input.sub,
    azp: input.azp,
    scope: input.scope,
    ...(input.act ? { act: input.act } : {}),
    env: oauthEnvironment(),
    iat: now,
    exp: now + tokenTtlSeconds(input.ttlSeconds),
    jti: crypto.randomUUID(),
  };
  return { token: await sign(claims), expiresAt: claims.exp, claims };
}

/** The lore JWT: same signer, different audience and lore-specific claims. */
export async function signLoreToken(input: {
  sub: string;
  azp: string;
  scope: string;
  act?: { sub: string };
}): Promise<{ token: string; expiresAt: number; claims: TokenClaims }> {
  const now = Math.floor(Date.now() / 1000);
  const claims: TokenClaims = {
    iss: oauthIssuer(),
    aud: envConfigs.vcs_jwt_audience || 'lore-service',
    sub: input.sub,
    azp: input.azp,
    scope: input.scope,
    ...(input.act ? { act: input.act } : {}),
    permissions: permissionsForScope(input.scope),
    ...(vcsRootDomains().length > 0 ? { root_domains: vcsRootDomains() } : {}),
    env: oauthEnvironment(),
    iat: now,
    exp: now + tokenTtlSeconds(),
    jti: crypto.randomUUID(),
  };
  return { token: await sign(claims), expiresAt: claims.exp, claims };
}

/** The port implementation the use cases receive. */
export const oauthSigner: import('./ports').TokenSigner = {
  issuer: () => oauthIssuer(),
  signAccess: (input) => signAccessToken(input),
  signLore: (input) => signLoreToken(input),
  verify: (token) => verifyAccessToken(token),
};

/** Verify a token against the keys this deployment publishes. */
export async function verifyAccessToken(
  token: string
): Promise<TokenClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(fromB64url(parts[0])) as {
      alg?: string;
      typ?: string;
      kid?: string;
    };
    if (header.alg !== undefined && header.alg !== 'RS256') return null;
    if (header.typ !== undefined && header.typ !== 'JWT') return null;
    const payload = JSON.parse(fromB64url(parts[1])) as TokenClaims;
    const keys = vcsOwnJwks().keys;
    const candidates = header.kid
      ? keys.filter((k) => (k as RsaJwk).kid === header.kid)
      : keys;
    const signature = Buffer.from(parts[2], 'base64url');
    const input = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    for (const jwk of candidates) {
      const key = await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      );
      const ok = await crypto.subtle.verify(
        { name: 'RSASSA-PKCS1-v1_5' },
        key,
        signature,
        input
      );
      if (!ok) continue;
      if (payload.iss !== oauthIssuer()) return null;
      if (!payload.exp || payload.exp * 1000 <= Date.now()) return null;
      return payload;
    }
    return null;
  } catch {
    return null;
  }
}
