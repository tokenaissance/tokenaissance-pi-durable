import { envConfigs } from '@/config';

import { VcsError } from './bridge';

/**
 * The credential the VCS accepts.
 *
 * The Worker is the identity provider for version control: it authenticates the
 * agent (API key → RBAC), then signs a short-lived RS256 JWT that the VCS
 * verifies against the JWKS served at `/.well-known/jwks.json`. No credential
 * leaves for another process, and no service knows the agent's key.
 */
interface RsaJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

export interface VcsCredential {
  token: string;
  token_type: 'Bearer';
  user_id: string;
  resource: string;
  expires_at: string;
  auth_url: string;
}

/** The `iss` this deployment signs, and the identity the VCS resolves JWKS by. */
export function vcsIssuer(): string {
  return (envConfigs.vcs_jwt_issuer || envConfigs.app_url || '').replace(
    /\/+$/,
    ''
  );
}

/**
 * The domains the token may be sent to.
 *
 * The client refuses to send a token to a host the issuer did not name, so a
 * token with no `root_domains` cannot authenticate a clone or push at all. Each
 * entry also covers its subdomains.
 */
export function vcsRootDomains(): string[] {
  return (envConfigs.vcs_jwt_root_domains || '')
    .split(',')
    .map((entry) => entry.trim().replace(/^\./, ''))
    .filter(Boolean);
}

/**
 * Which deployment minted this token.
 *
 * The two environments share one VCS, and a person can hold an account in both
 * (same email, different user id). The token says which one it belongs to, so
 * an operator reading the VCS's audit trail can tell them apart. Explicit
 * `VCS_JWT_ENV` wins; otherwise the public host decides: `dev-…` is development.
 */
export function vcsEnvironment(): string {
  const configured = (envConfigs.vcs_jwt_env || '').trim();
  if (configured) return configured;
  try {
    const host = new URL(envConfigs.app_url).hostname;
    if (/^(dev[-.]|staging[-.]|test[-.])/.test(host)) return 'development';
  } catch {
    // A malformed public URL is not worth failing a token over.
  }
  return 'production';
}

/** The actions granted globally (tier 1: `permission_claim`). */
export function vcsPermissions(): string[] {
  const raw = envConfigs.vcs_jwt_permissions || 'read,write';
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

const b64url = (value: string | Uint8Array) =>
  Buffer.from(value).toString('base64url');

function readPrivateJwk(): RsaJwk | null {
  const raw = envConfigs.vcs_jwt_private_jwk;
  if (!raw) return null;
  try {
    const jwk = JSON.parse(raw) as RsaJwk;
    return jwk?.kty === 'RSA' && jwk.d ? jwk : null;
  } catch {
    return null;
  }
}

interface SigningKey {
  jwk: RsaJwk;
  key: CryptoKey;
}

// One import per isolate: importing an RSA key on every request would dominate
// the cost of the tool.
let signingKey: Promise<SigningKey | null> | null = null;

function loadSigningKey(): Promise<SigningKey | null> {
  signingKey ??= (async () => {
    const jwk = readPrivateJwk();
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

/** The public half, in the shape the VCS fetches. */
function publicJwk(jwk: RsaJwk): RsaJwk {
  return {
    kty: jwk.kty,
    n: jwk.n,
    e: jwk.e,
    kid: jwk.kid ?? 'vcs-1',
    alg: 'RS256',
    use: 'sig',
  };
}

/**
 * Public keys of the other deployments that may sign for the same VCS.
 *
 * A JWKS is published by one origin but the VCS accepts issuers from several
 * deployments. Each deployment serves its own key plus the others' public
 * halves, so whichever origin the VCS polls, it can verify every issuer — and
 * no deployment holds another's private key.
 */
function extraPublicJwks(): RsaJwk[] {
  const raw = envConfigs.vcs_jwt_extra_jwks;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as RsaJwk[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (jwk) => jwk?.kty === 'RSA' && jwk.n && jwk.e && !jwk.d
    );
  } catch {
    return [];
  }
}

export function vcsJwks(): { keys: RsaJwk[] } {
  const own = readPrivateJwk();
  const keys: RsaJwk[] = own ? [publicJwk(own)] : [];
  for (const jwk of extraPublicJwks()) {
    keys.push({
      kty: jwk.kty,
      n: jwk.n,
      e: jwk.e,
      kid: jwk.kid ?? `vcs-extra-${keys.length}`,
      alg: 'RS256',
      use: 'sig',
    });
  }
  return { keys };
}

/**
 * RFC 8414 discovery for the issuer.
 *
 * Lore fetches this at startup whenever `[server.auth.oidc]` is configured —
 * which its settings validation requires when auth is on and no gRPC auth
 * service is advertised. Only `issuer` and `jwks_uri` are read; the rest keeps
 * the document well formed for any other client.
 */
export function vcsDiscovery(origin: string) {
  const issuer = vcsIssuer() || origin.replace(/\/+$/, '');
  return {
    issuer,
    jwks_uri: `${issuer}/.well-known/jwks.json`,
    response_types_supported: ['code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
  };
}

export async function issueVcsToken(userId: string): Promise<VcsCredential> {
  const loaded = await loadSigningKey();
  const issuer = vcsIssuer();
  if (!loaded || !issuer)
    throw new VcsError('VCS token signing is not configured', 503);

  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.max(60, Number(envConfigs.vcs_jwt_ttl_seconds) || 300);
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    kid: loaded.jwk.kid ?? 'vcs-1',
  };
  const payload = {
    iss: issuer,
    aud: envConfigs.vcs_jwt_audience || 'lore-service',
    sub: userId,
    iat: now,
    exp: now + ttl,
    jti: crypto.randomUUID(),
    env: vcsEnvironment(),
    permissions: vcsPermissions(),
    ...(vcsRootDomains().length > 0 ? { root_domains: vcsRootDomains() } : {}),
  };

  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    loaded.key,
    new TextEncoder().encode(signingInput)
  );

  return {
    token: `${signingInput}.${b64url(new Uint8Array(signature))}`,
    token_type: 'Bearer',
    user_id: userId,
    resource: '',
    expires_at: new Date((now + ttl) * 1000).toISOString(),
    auth_url: issuer,
  };
}
