# VCS MCP (`/api/mcp/vcs`)

A second MCP endpoint, alongside the admin one. It exposes version control to an
agent and forwards every operation to the **bridge** running in the Kubernetes
cluster; this Worker never touches the repository itself.

```
agent ──MCP/HTTPS──▶ Worker (/api/mcp/vcs) ──HTTPS + service token──▶ bridge ──CLI──▶ VCS
```

## Diagrams

- [Two-tool MCP and the auth-only bridge](https://app.excalidraw.com/s/9Zq6XgRe98z/Aklfx0M5OWv)
- [auth flow: agent key → CLI login → identity token](https://app.excalidraw.com/s/9Zq6XgRe98z/7nN3cawESaK)

## Authentication and permissions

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
  "bridge": { "reachable": true, "backend": "up", "latency_ms": 3 },
  "idp_configured": true,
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

| var                | who reads it   | meaning                                                     |
| ------------------ | -------------- | ----------------------------------------------------------- |
| `VCS_BRIDGE_URL`   | **the Worker** | origin of the bridge, e.g. `https://vcs-bridge.example.com` |
| `VCS_BRIDGE_TOKEN` | **the Worker** | service token the bridge accepts                            |
| `VCS_URL`          | **the bridge** | the VCS server, passed to `lore auth login`                 |
| `VCS_TOKEN_TYPE`   | **the bridge** | `--token-type` for that login (default `lore`)              |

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

| scheme                | transport    | port  |
| --------------------- | ------------ | ----- |
| `lore://`, `lores://` | QUIC (UDP)   | 41337 |
| `urc://`, `urcs://`   | QUIC, legacy | 41337 |
| `grpc://`, `grpcs://` | gRPC (TCP)   | 41337 |
| _(no scheme)_         | `lores://`   | 41337 |

So `lores://lore:41337` or `grpcs://vcs.example.com` are valid, while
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

## `vcs_auth`: how the credential is obtained, and where

The agent holds a credential for this application; the VCS accepts its own. The
bridge bridges that gap with the VCS CLI, which already knows how to log in,
cache the identity and report its expiry:

```

agent ──Bearer A──▶ MCP Worker ──A in the body──▶ bridge ──LORE_TOKEN=A──▶ CLI
CLI: auth login <VCS_URL>
CLI: auth info --with-identity-token
◀── { token, user_id, expires_at, auth_url }

```

The caller's credential reaches the CLI through its **environment**, never argv,
and the token the CLI cached is the only thing that travels back.

### Why not an RFC 8693 token exchange

The first design had the Worker trade the agent key for a scoped VCS token at an
external IdP. It does not work, and the reason is worth keeping:

- the agent key (`sa_admin_…`) is minted by this application and **only this
  application's database can validate it**. No external IdP has ever seen it, so
  `subject_token` is unverifiable there.
- the VCS already has a client that knows how to exchange a credential for a
  scoped one. Writing a second implementation at the edge means owning token
  minting, expiry and revocation twice.

So the exchange happens where the knowledge already is: in the bridge, through
the VCS CLI. The Worker's job stays narrow — authenticate the caller, check
`vcs.auth`, forward the credential, return what came back.

### What the caller receives

```json
{
  "token": "…",
  "token_type": "Bearer",
  "user_id": "…",
  "resource": "",
  "expires_at": "2026-10-27T01:33:20.000Z",
  "auth_url": "lores://vcs.example.com"
}
```

That token is the agent's data-plane credential: it goes straight to the VCS over
41337 (`clone · branch · commit · push`), never back through this Worker. The
control plane carries small requests and credentials; the data plane carries
bytes.

`expires_at` is what the CLI reported for its cached identity. When it passes,
the client calls `vcs_auth` again — there is no refresh endpoint, and nothing is
persisted between calls.
