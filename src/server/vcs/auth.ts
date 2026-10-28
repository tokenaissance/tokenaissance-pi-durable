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
 * Only this deployment's signing key. Access tokens (`aud=mcp`) are minted by
 * this Worker and must never verify against a peer deployment's public key:
 * otherwise a dev key could sign a token with a production `iss` that
 * production's MCP accepts. The full JWKS still publishes peer keys for lore.
 */
export function vcsOwnJwks(): { keys: RsaJwk[] } {
  const own = readPrivateJwk();
  return { keys: own ? [publicJwk(own)] : [] };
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
