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

| var                | who reads it                | meaning                                                       |
| ------------------ | --------------------------- | ------------------------------------------------------------- |
| `VCS_BRIDGE_URL`   | **the Worker**              | origin of the bridge, e.g. `https://vcs-bridge.example.com`   |
| `VCS_BRIDGE_TOKEN` | **the Worker**              | service token the bridge accepts                              |
| `VCS_URL`          | **the bridge, via the CLI** | the VCS server, passed as the remote URL to `lore auth login` |
| `VCS_TOKEN_TYPE`   | **the bridge, via the CLI** | `--token-type` for that login (default `lore`)                |

`VCS_URL` is the one that surprises people: the Worker never connects to it. It
only forwards the string to the bridge, which runs

```bash
lore auth login "$VCS_URL" --token-type "$VCS_TOKEN_TYPE"
```

so the address has to be reachable **from the bridge's network**, not from the
edge. In a cluster that can be `http://lore:41337`; from a droplet behind
ingress it is the public `https://…` or `grpcs://…:41337` form. The Worker reads
it for two other reasons only: to decide `auth_configured` in `vcs_health`, and
to fill `authorization_servers` in the metadata below.

Unset `VCS_URL` and `vcs_auth` answers `503 vcs_auth is not configured` instead
of failing somewhere inside the call, and the metadata loses
`authorization_servers` — a client that needs to discover where to authenticate
then has nowhere to go.

### `resource` has to match the endpoint

RFC 9728 metadata is only useful if its `resource` is the identifier the client
actually called. Ours comes from `app_url`, so the endpoint and the metadata
must be served on the **same host**:

```
resource                = https://vcs.example.com
endpoint                = https://vcs.example.com/api/mcp/vcs
401 → resource_metadata = https://vcs.example.com/.well-known/oauth-protected-resource
```

The challenge is built from the request origin, so a Worker reachable on two
hostnames (a `*.workers.dev` one and a custom domain) will describe itself as
whichever host the client used while `resource` keeps naming `app_url`. That is
harmless on the host that matches `app_url` and confusing on the other: point
clients at the custom domain, or redirect the alias.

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
that is a credential, which `vcs_token` mints (below).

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

```
POST https://idp.example.com/token
grant_type=urn:ietf:params:oauth:grant-type:token-exchange
subject_token=<A>
subject_token_type=urn:ietf:params:oauth:token-type:access_token
audience=vcs
resource=https://vcs.example.com/partitions/wayfare
```

The IdP validates `A`, checks that this user may touch `wayfare`, and issues a
**new, narrower** `B`: audience `vcs`, that one resource, a short TTL. It is not
a copy of `A`; it is a token minted after `A` proved who was asking.

### Why the exchange stays at the edge

| If the bridge exchanged                                                   | With the exchange at the edge                                      |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| the bridge must hold the agent's `A` to use as subject_token              | `A` never leaves the edge; the bridge never sees a user credential |
| `B` is attributable to the service, so VCS audit cannot tell agents apart | `B` is attributable to the real caller                             |
| the bridge grows from executor into credential handler                    | the bridge stays stateless with a service token only               |

Both halves of the rule therefore hold: **the exchange happens at the edge, the
execution happens in the bridge.**

### The closed loop

```
1. agent → MCP   vcs_token({ partition: "wayfare" })
                 ← { access_token: B, resource: "…/partitions/wayfare", expires_in: 300 }
2. agent → VCS   direct, 41337 / QUIC, Authorization: Bearer B
                 clone · commit · push
```

Step 2 never touches this Worker: the control plane carries small requests and
credentials, the data plane carries bytes. That is what makes the agent workflow
whole — create a branch over MCP, edit locally, commit, exchange, push directly.

### Three prerequisites

1. **The IdP supports RFC 8693.** Keycloak does out of the box; Auth0 needs an
   Action; Cloudflare Access does not. This is a hard constraint when choosing an
   IdP, not a detail.
2. **The VCS enforces Tier 2.** Without `resource_claim` and
   `resource_id_template` in `[server.auth]`, the `resource` on `B` is not
   checked and nothing was actually narrowed.
3. **Short TTL, never persisted.** Minutes, not hours, and the credential appears
   only in the tool result — it must not be written to a transcript or a log.

### If the IdP cannot do token exchange

- **Long-lived per-partition tokens.** The IdP issues `B` directly and the agent
  uses it as-is. Simple, but there is no step-down: `B` is itself the standing
  credential.
- **Self-signed.** This Worker signs a JWT with audience `vcs` from its own key,
  and the VCS trusts that issuer. Workable, but you have built a small IdP and
  now own its revocation and audit too.
