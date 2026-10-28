# VCS MCP (`/api/mcp/vcs`)

A second MCP endpoint, alongside the admin one. It hands an agent a credential
for the version-control service — this Worker signs it, the VCS verifies it — and
reports whether the VCS is alive. The Worker never touches the repository
itself.

```
agent ──MCP/HTTPS──▶ Worker (/api/mcp/vcs) ──signs RS256──▶ token ──▶ agent
                          │
                          └── /.well-known/jwks.json ◀── VCS verifies locally
```

## Status

**User MCP: OAuth-only (implemented).** `/api/mcp/vcs` accepts an OAuth 2.1 access
token with `aud=mcp` — Authorization Code + PKCE, Device Code, or Client
Credentials — and `vcs_auth` performs an RFC 8693 token exchange for a short-lived
lore JWT (`aud=lore-service`). It no longer accepts an admin agent key.

**Data plane verified (2026-10-28):** OAuth device flow → access token → RFC 8693
lore JWT → `lore` CLI clone/branch/commit/push succeeded through a
`kubectl port-forward` to the in-cluster `lore:41337`. Public
`vcs.tokenaissance.com:41337` is Cloudflare-proxied and **not routed**: public
`grpc://`/`lores://` fail and public QUIC times out. The in-cluster QUIC listener
works with ALPN `urc/0.2`; lore CLI 0.11/0.12 actually uses gRPC even for
`lore://`. To expose the data plane, use a 443 gRPC ingress on a new host, or
Spectrum/DNS-only for 41337.

The protocol-level description below still documents the previous B2 machine-only
flow (agent API key → `vcs_auth`); read it as the pre-OAuth reference for that
path, not as the current user-plane contract. Design, and the files/endpoints
that implement it: [oauth-lore-design.md](oauth-lore-design.md).

**Admin Agent API: unchanged.** Agent keys (`sa_admin_…`) and better-auth admin
sessions keep working exactly as before; admin automation stays out of scope for
that design.

**Current tool scopes:** `vcs_health` needs a valid `aud=mcp` token but no scope;
`vcs_auth` needs `lore:write` (the legacy `vcs.auth` is accepted for compatibility).

## Diagrams

- [VCS auth (OAuth implemented): grants, one VCS](https://app.excalidraw.com/s/9Zq6XgRe98z/3XFtTJmQeuH)
- [pi-durable MCP (OAuth user / unchanged admin)](https://app.excalidraw.com/s/9Zq6XgRe98z/2HKKSdtltm)

## Historical B2 reference (superseded)

The following endpoint and permission description is the pre-OAuth B2 contract;
it is kept for comparison, not as the current user-plane contract.

### Authentication and permissions

The endpoint is machine-only: cookies never authorize it, and a caller must send
`Authorization: Bearer <agent API key>`. The key resolves to an agent account
through the existing admin-key path, and the account's RBAC roles decide what the
tools may do:

| tool         | permission |
| ------------ | ---------- |
| `vcs_auth`   | `vcs.auth` |
| `vcs_health` | _(none)_   |

Two tools, on purpose. This endpoint hands out a credential and answers whether
it is alive; everything else — listing repositories, creating branches, taking
locks, clone, commit, push — belongs to the client, which already has a working
copy and a CLI.

### Resetting a test environment

`pnpm rbac:init` inserts what is missing and skips what exists — it never deletes.
A database that still holds `vcs.read` / `vcs.write` / `vcs.token` therefore keeps
those rows after a re-seed, and anyone granted the old code silently loses access
because nothing checks it.

Before a release there is no data worth carrying, so reset instead of migrating.
The local database is `data/local.db` (see `DATABASE_URL` in `.env.example`):

```bash
rm -f data/local.db
pnpm db:push                 # recreate the schema
pnpm rbac:init               # seed the current codes
# pnpm may refuse with ERR_PNPM_VERIFY_DEPS_BEFORE_RUN in this repo; the same
# commands by hand are:
#   npx drizzle-kit push --dialect=sqlite --schema=./src/config/db/schema.sqlite.ts --url=file:data/local.db --force
#   node --import tsx scripts/init-rbac.ts
```

For D1 there is no file to delete; clear the seeded rows and re-seed:

```bash
pnpm dlx wrangler d1 execute pi-durable-db --remote \
  --command "DELETE FROM role_permission; DELETE FROM permission; DELETE FROM role;"
pnpm rbac:init
```

Verified on a throwaway database: seeding `vcs.token` and re-running `rbac:init`
alone left **both** codes in place (`vcs.token`, `vcs.auth`); dropping the file
first left only `vcs.auth` (41 permissions total).

If an environment ever does hold data worth keeping, the alternative is a one-off
`UPDATE permission SET code = 'vcs.auth' WHERE code = 'vcs.token'` plus deleting
the two retired rows — it lived in `scripts/migrate-vcs-permissions.ts` at commit
`e8c2d0f` before the pre-release cleanup.

There is one authority, and it is named after the one tool that grants anything:
`vcs.auth`. Earlier revisions had `vcs.read`, `vcs.write` and `vcs.token`, which
described operations this endpoint no longer performs; granting them would hand
out permissions nothing checks.

A missing permission returns the tool result with `isError: true` rather than a
silent empty answer, so the agent can tell "not allowed" from "nothing there".

## Liveness: `vcs_health`

The cheapest call on the endpoint, and the only one that needs no permission — a
caller that can do nothing else still deserves an answer to "are you there?".

```json
{
  "ok": true,
  "worker": "up",
  "bridge": { "reachable": true, "backend": "up", "latencyMs": 3 },
  "auth_configured": true,
  "request_id": "…"
}
```

It distinguishes three states that a single HTTP status cannot:

| State                                       | What it means                                           |
| ------------------------------------------- | ------------------------------------------------------- |
| `worker: "up"`, `bridge.reachable: false`   | the edge answers, the cluster path does not             |
| `bridge.reachable: true`, `backend: "down"` | the bridge answers and reports the VCS is not answering |
| `ok: true`                                  | all three are alive                                     |

A refused connection is reported (`reachable: false`), never raised, so the tool
still returns a body when everything downstream is dead.

`request_id` is the same id the bridge logs, so a health complaint can be traced
without guessing which call it was.

## Configuration

Each side keeps only what it can see. The Worker talks to the bridge; the bridge
talks to the VCS.

| var                    | who reads it   | meaning                                                                   |
| ---------------------- | -------------- | ------------------------------------------------------------------------- |
| `VCS_BRIDGE_URL`       | **the Worker** | origin of the bridge, e.g. `https://vcs-bridge.example.com`               |
| `VCS_BRIDGE_TOKEN`     | **the Worker** | service token the bridge accepts                                          |
| `VCS_JWT_PRIVATE_JWK`  | **the Worker** | private RSA JWK (RS256) the token is signed with; never leaves the Worker |
| `VCS_JWT_ISSUER`       | **the Worker** | `iss` the VCS trusts; defaults to the public URL                          |
| `VCS_JWT_AUDIENCE`     | **the Worker** | `aud` the VCS requires (default `lore-service`)                           |
| `VCS_JWT_TTL_SECONDS`  | **the Worker** | token lifetime (default 300)                                              |
| `VCS_JWT_ROOT_DOMAINS` | **the Worker** | domains the token may be sent to; the client refuses one that names none  |
| `VCS_JWT_EXTRA_JWKS`   | **the Worker** | public keys of other deployments that sign for the same VCS (JSON array)  |
| `VCS_URL`              | **the bridge** | the VCS server, only used by the retired CLI login path                   |
| `VCS_TOKEN_TYPE`       | **the bridge** | `--token-type` for that retired path (default `lore`)                     |

The Worker does **not** carry `VCS_URL`. It used to forward it, which meant two
places had to agree on where the backend lives — and a dev Worker could point a
prod bridge somewhere it did not belong. Now the address is configured once, in
the environment of the component that uses it:

```bash
# on the bridge, next to the VCS
lore auth login "$VCS_URL" --token-type "$VCS_TOKEN_TYPE"
```

`VCS_URL` is not an HTTP URL. The CLI picks the transport from the scheme
(`lore-transport/src/connection.rs`), and only these are registered:

| scheme                | transport                                     | port  |
| --------------------- | --------------------------------------------- | ----- |
| `lore://`, `lores://` | QUIC (UDP) in server; CLI 0.11/0.12 uses gRPC | 41337 |
| `urc://`, `urcs://`   | QUIC, legacy                                  | 41337 |
| `grpc://`, `grpcs://` | gRPC (TCP)                                    | 41337 |
| _(no scheme)_         | `lores://`                                    | 41337 |

The CLI observation matters: 0.11/0.12 map both `lore://` and `lores://` to
gRPC over HTTP/HTTPS. The server's QUIC listener was verified separately with
`openssl s_client -quic -alpn urc/0.2`. Public Cloudflare does not route 41337,
so neither path works externally until the data plane is exposed.

So `lores://lore:41337` or `grpcs://vcs.example.com` are valid when the data plane is reachable, while
`https://vcs.example.com` and `http://lore:41337` are rejected as
"remote … is invalid" — 41339 is the content port and never appears here.
gRPC defaults to `verify_client_certs = true`, so `grpcs://` needs the CLI to
present a client certificate.

The bridge reports the consequence in `/health` as `configured`; the Worker
passes it through as `auth_configured` and never needs to know why it is false.
With no `VCS_URL` the bridge answers `503 auth.token is not configured`, and
`vcs_auth` relays that instead of failing somewhere inside the call.

### `resource` is the public URL

RFC 9728 metadata is only useful if its `resource` is the identifier the client
actually called. Ours is the deployment's **public URL** — `VITE_APP_URL`, read as
`app_url`; on dev that is `https://dev-new.tokenaissance.com` — so the endpoint and
the metadata have to be served on that same host:

```text
resource                = <public URL>            # VITE_APP_URL
endpoint                = <public URL>/api/mcp/vcs
401 → resource_metadata = <public URL>/.well-known/oauth-protected-resource
```

Two ways this goes wrong:

- **`VITE_APP_URL` unset.** `issuerOf()` falls back to the request origin, so
  `resource` silently follows whichever hostname the client used. Configure the
  public URL instead of relying on that fallback.
- **A second hostname.** The challenge is always built from the request origin, so
  a Worker answering on both `*.workers.dev` and a custom domain describes itself
  as the host the client picked while `resource` keeps naming `VITE_APP_URL`.
  Harmless on the matching host, confusing on the other: point clients at the
  public URL, or redirect the alias.

## Log correlation

Each request gets a `crypto.randomUUID()` at the edge. It is:

- returned in the `x-request-id` response header,
- sent to the bridge as `x-request-id`, and
- written to both logs (edge: `svc: "edge"`, bridge: `svc: "bridge"`).

So one client request is exactly one line in each place, joinable on
`request_id`. The bridge also receives `x-client-id` (the actor's user id) and
logs it, which is how "who did this" survives the hop without the bridge
knowing anything about accounts.

## What does not go through here

`clone` and `push`. They are long-lived and large, and a Worker request is the
wrong place for them; the client speaks to the VCS directly. What it needs for
that is a credential, which `vcs_auth` hands out (below).

## `vcs_auth`: exchange an OAuth token for a lore JWT

The caller already holds an OAuth access token with `aud=mcp` (PKCE, device code,
or client credentials). `vcs_auth` verifies it, checks `lore:write`, and performs
an RFC 8693-style exchange into a short-lived lore JWT. There is no agent API
key on this user-plane path.

```
agent ──Bearer <aud=mcp token>──▶ MCP Worker ──(verify aud/scope)──▶ signs lore JWT
   ◀── { token, token_type, user_id, expires_at, auth_url, scope } ──
agent ──Bearer <lore JWT>──▶ VCS (verifies against the Worker's JWKS)
```

The response fields are exactly those returned by `exchangeForLore`: `token`,
`token_type: "Bearer"`, `user_id` (the `sub`), `expires_at`, `auth_url`, and the
issued `scope`. A requested `scope` is intersected with the subject token; an
unknown or over-broad request fails with `invalid_scope`. With no requested
scope, `vcs_auth` (which requires `lore:write`) copies the subject scope; the
standalone token-exchange endpoint defaults to `lore:write` as well.

The lore JWT carries the claims the VCS authorizes on:

| claim          | value                                                              |
| -------------- | ------------------------------------------------------------------ |
| `iss`          | the Worker's issuer (`VCS_JWT_ISSUER` or public URL)               |
| `aud`          | `VCS_JWT_AUDIENCE` (default `lore-service`)                        |
| `sub`          | the user or service account from the access token                  |
| `azp`          | the OAuth client that obtained the access token                    |
| `scope`        | the exchanged scope (copied/downscoped)                            |
| `iat` / `exp`  | issued now, `VCS_JWT_TTL_SECONDS` long (default 300s)              |
| `jti`          | random, so two tokens differ                                       |
| `permissions`  | derived from scope (`lore:read` → read; `lore:write` → read+write) |
| `root_domains` | `VCS_JWT_ROOT_DOMAINS`, split on commas                            |
| `env`          | the deployment environment                                         |
| `act`          | optional delegation, preserved from the subject token              |

The VCS finds the public half at `/.well-known/jwks.json` and the issuer
document at `/.well-known/openid-configuration`. Both are public: they contain
only public key material.

### Two deployments, one VCS

Development and production sign with **separate keys**. Each Worker publishes
its own public key plus the other's (`VCS_JWT_EXTRA_JWKS`), and the VCS is
configured with both issuers and one JWKS endpoint.

Access tokens are different: `verifyAccessToken` verifies them against **only
this Worker's own key**, so a dev signing key cannot mint a production
`aud=mcp` token by setting `iss` to the production issuer. The shared JWKS still
trusts both issuers for lore JWTs, because one VCS serves both environments;
that is a deliberate shared-trust boundary, not full key isolation. A dev key
compromise can therefore still mint a lore JWT accepted by the shared VCS.

```
dev  (key vcs-1, iss dev-new.…)  ─┐
                                  ├─ JWKS: vcs-1 + vcs-2 ─▶ VCS (jwt_issuer: both)
prod (key vcs-2, iss new.…)      ─┘
```

`env` names the deployment that minted the token. The two environments share
one VCS, and a person can register the same email in both; the user id (`sub`)
is already a per-deployment UUID, and `env` makes the origin explicit for the
VCS's audit trail and any environment-scoped policy added later.

`root_domains` is not optional in practice: the VCS client refuses to send a
token to a host the issuer did not name, so a token without it cannot
authenticate a clone or push. List every host agents dial — the public one and,
inside the cluster, the service name (`lore`).

### Why the Worker signs

An earlier revision forwarded the caller's credential to a cluster bridge that
ran the VCS CLI (`lore auth login`). That could not work: the admin agent key is
`sa_admin_…`, minted by this application, and **only this application's
database can validate it**. An external identity provider has never seen it, so
no exchange endpoint could verify it — and the VCS's own CLI treats the
credential as a JWT and fails.

Signing here keeps the trust boundary where the credential is validated: this
Worker. The VCS holds no signing key and mints no token; it verifies a
signature against a key set it fetches from us.

### What the caller receives

```json
{
  "token": "<jwt>",
  "token_type": "Bearer",
  "user_id": "<user or service account id>",
  "expires_at": "2026-10-27T01:33:20.000Z",
  "auth_url": "https://dev-new.tokenaissance.com",
  "scope": "lore:read lore:write"
}
```

That token is the data-plane credential: it goes straight to the VCS over
41337 (`clone · branch · commit · push`), never back through this Worker. Public
41337 is not routed by Cloudflare; the CLI must reach a 443 gRPC ingress or a
Spectrum/DNS-only endpoint. When it expires the client calls `vcs_auth` again —
there is no refresh endpoint, and nothing is persisted between calls.

The bridge remains only for `vcs_health` (it is the process next to the VCS, so
it can report whether the VCS answers). It plays no part in issuing credentials.
