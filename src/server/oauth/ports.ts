/**
 * Ports the use cases own. Adapters (D1, WebCrypto, the Worker clock) implement
 * these; the domain and use cases never import an adapter.
 */
import type {
  AuthorizationCode,
  DeviceCodeRecord,
  OAuthClient,
  RefreshTokenRecord,
  TokenClaims,
} from './domain';

/** Wall-clock seconds since the epoch. The only time source a use case reads. */
export interface Clock {
  now(): number;
}

export interface Secrets {
  /** `bytes` bytes of randomness as an unpadded base64url string (record ids, codes). */
  random(bytes?: number): string;
  /** `length` characters drawn uniformly from `alphabet` (device user codes). */
  randomString(alphabet: string, length: number): string;
  sha256(value: string): Promise<string>;
  /** Constant-time-ish comparison for short secrets. */
  equals(a: string, b: string): boolean;
}

export interface SignedToken {
  token: string;
  expiresAt: number;
  claims: TokenClaims;
}

export interface TokenSigner {
  /** The `iss` this deployment signs, and the origin clients are sent to. */
  issuer(): string;
  /** User/service token for the MCP resource (aud=mcp). */
  signAccess(input: {
    sub: string;
    azp: string;
    scope: string;
    aud?: 'mcp' | 'lore-service';
    ttlSeconds?: number;
    act?: { sub: string };
  }): Promise<SignedToken>;
  /** The lore JWT (aud=lore-service, permissions, root_domains, env). */
  signLore(input: {
    sub: string;
    azp: string;
    scope: string;
    act?: { sub: string };
  }): Promise<SignedToken>;
  verify(token: string): Promise<TokenClaims | null>;
}

export interface ClientRepository {
  findByClientId(clientId: string): Promise<OAuthClient | null>;
  create(
    client: OAuthClient & { clientSecretHash: string | null }
  ): Promise<void>;
}

export interface ConsentRepository {
  has(userId: string, clientId: string, scopes: string[]): Promise<boolean>;
  record(userId: string, clientId: string, scopes: string[]): Promise<void>;
}

export interface CodeRepository {
  create(code: AuthorizationCode & { codeHash: string }): Promise<void>;
  /** One-shot: returns the row only if it was unused and unexpired. */
  consume(codeHash: string, now: number): Promise<AuthorizationCode | null>;
}

export interface RefreshRepository {
  create(
    token: RefreshTokenRecord & {
      refreshHash: string;
      rotatedFrom: string | null;
    }
  ): Promise<void>;
  find(refreshHash: string): Promise<RefreshTokenRecord | null>;
  /**
   * Revoke `oldId` and insert the rotated token as one rotation. Returns false
   * when `oldId` was already revoked — the caller presented a stale token.
   */
  rotate(
    oldId: string,
    token: RefreshTokenRecord & {
      refreshHash: string;
      rotatedFrom: string | null;
    },
    now: number
  ): Promise<boolean>;
  revoke(refreshHash: string, now: number): Promise<void>;
  /** Replay containment: revoke every live refresh token for this user/client. */
  revokeFamily(userId: string, clientId: string, now: number): Promise<void>;
}

export interface DeviceRepository {
  create(device: DeviceCodeRecord & { deviceCodeHash: string }): Promise<void>;
  findByDeviceCode(deviceCodeHash: string): Promise<DeviceCodeRecord | null>;
  findByUserCode(userCode: string): Promise<DeviceCodeRecord | null>;
  approve(
    userCode: string,
    userId: string,
    now: number
  ): Promise<DeviceCodeRecord | null>;
  /** Returns false when no pending, unexpired device code has that user code. */
  deny(userCode: string, now: number): Promise<boolean>;
  /** One-shot consume of an approved device code; false if it was already consumed. */
  markConsumed(id: string, now: number): Promise<boolean>;
  /** Atomic poll slot: false when another poll already used this interval. */
  markPolled(id: string, now: number, interval: number): Promise<boolean>;
  /** Increase the backoff after a premature poll. */
  bumpPollInterval(id: string, interval: number): Promise<void>;
}

export interface Repositories {
  clients: ClientRepository;
  consents: ConsentRepository;
  codes: CodeRepository;
  refresh: RefreshRepository;
  devices: DeviceRepository;
}

/**
 * Everything a use case may touch. The composition root (`deps.ts`) builds it
 * from the concrete adapters; tests build it the same way.
 */
export interface OAuthDeps {
  repos: Repositories;
  signer: TokenSigner;
  clock: Clock;
  secrets: Secrets;
}
