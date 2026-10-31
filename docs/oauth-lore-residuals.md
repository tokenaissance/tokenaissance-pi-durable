# OAuth/lore residual design review

Status of the six residual items after the OAuth implementation review. The
code fixes are on `dev`; the shared-VCS and public-data-plane items need
infrastructure or an upstream VCS change.

## 1. Shared VCS: lore JWT trust is cross-key

**Problem.** `vcsJwks()` publishes this deployment's key plus
`VCS_JWT_EXTRA_JWKS`. Lore matches `iss` against its configured issuers and
verifies with the fetched key set, but does not bind a `kid` to an issuer. A dev
key can therefore sign a lore JWT with a production `iss`, and the shared VCS
accepts it. Access tokens are fixed: `verifyAccessToken()` now uses
`vcsOwnJwks()` only, so the same trick cannot mint a production `aud=mcp` token.

**Options.**

1. **Bind `kid` to issuer in lore** (preferred). Add a `kid → issuer` allowlist
   to lore's JWKS verifier; unknown pairs fail. This preserves one VCS.
2. **Separate VCS per environment.** Strongest isolation; duplicate deployment,
   storage, and DNS.
3. **Do not publish peer keys.** Breaks the shared dev/prod VCS; dev data plane
   cannot verify on the production VCS.

**Decision.** Do not fake isolation in the Worker. Keep the documented
shared-trust boundary and require option 1 or 2 before treating dev/prod as
isolated. A production deployment must not claim “a dev key cannot mint a
production identity” for lore JWTs.

**Status.** Documented; upstream/infra change outstanding.

## 2. Refresh family revocation and rotation atomicity

**Problem.** A lost response makes a legitimate client retry the old refresh
token. Treating that as replay immediately revoked every refresh token for the
user/client. `rotate()` also did an UPDATE and a separate INSERT.

**Decision.**

- A replay inside **30 seconds** of the old token's revocation returns
  `invalid_grant` but does **not** revoke the family. This covers the common
  “response lost, retry” race.
- A replay after the grace window revokes the family (RFC 9700).
- `rotate()` runs in a transaction on SQLite/Postgres/MySQL. D1 has no
  interactive transaction in this adapter, so D1 keeps the two-statement path
  and is documented as a residual.

**Status.** Grace window and transactional rotate implemented; D1 atomicity
outstanding.

## 3. Device throttle: read-then-write and no backoff

**Problem.** Parallel polls could all pass the interval check, and `slow_down`
did not increase the interval.

**Decision.**

- One conditional UPDATE is the poll slot: it succeeds only when
  `last_polled_at` is null or at least the current interval old.
- A losing poll increments `poll_interval` by 5s (capped at 60s) and returns
  `slow_down`.
- Approved codes may be collected immediately; only pending polls are throttled.
- `poll_interval` is persisted in all four schema dialects.

**Status.** Implemented and covered by a parallel-poll test.

Existing databases need the new column:

```sql
ALTER TABLE oauth_device_code ADD COLUMN poll_interval integer NOT NULL DEFAULT 5;
```

## 4. `getDeviceRequest` nested server function

**Problem.** The page server function called another `createServerFn`, which
depends on TanStack request context and could silently return empty if the
execution boundary changed.

**Decision.** Extract `loadDeviceRequest(deps, userCode)` into
`src/server/oauth/device-view.ts`; the server function checks the session and
calls this pure repository function. A unit test covers the lookup without
TanStack.

**Status.** Implemented and tested.

## 5. Public data plane: 41337 is not routed

**Problem.** Cloudflare proxies `vcs.tokenaissance.com` but does not forward
port 41337. TCP/TLS/gRPC and UDP/QUIC both fail publicly; the cluster service is
healthy.

**Options.**

1. **443 gRPC** on `vcs-grpc.tokenaissance.com`, Cloudflare gRPC enabled, ingress
   `backend-protocol: GRPC` to `lore:41337` (current CLI uses gRPC).
2. **Spectrum** for TCP+UDP 41337 (Enterprise).
3. **DNS-only** `vcs-data` A record to the origin (exposes origin; needs firewall
   and mTLS).

**Decision.** Implement option 1 as the default, with the manifest in
`deploy/lore-grpc-ingress.example.yaml` and the runbook in
`docs/lore-grpc-data-plane.md`. Spectrum/DNS-only remains for QUIC/raw 41337.
Not applied here: it needs a new DNS name/TLS certificate and a Cloudflare
gRPC toggle.

## 6. `act` was reserved

**Problem.** The docs and claims diagram listed `act`, but no grant populated it.

**Decision.** `exchangeForLore()` sets `act={sub: azp}` when the subject token
does not already carry one. An explicit delegation is preserved. This makes
`act` the OAuth client acting on the user's behalf, not a new grant type.

**Status.** Implemented; claims tests assert it.
