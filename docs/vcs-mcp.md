# VCS MCP (`/api/mcp/vcs`)

A second MCP endpoint, alongside the admin one. It exposes version control to an
agent and forwards every operation to the **bridge** running in the Kubernetes
cluster; this Worker never touches the repository itself.

```
agent ──MCP/HTTPS──▶ Worker (/api/mcp/vcs) ──HTTPS + service token──▶ bridge ──CLI──▶ VCS
```

## Authentication and permissions

The endpoint is machine-only: cookies never authorize it, and a caller must send
`Authorization: Bearer <agent API key>`. The key resolves to an agent account
through the existing admin-key path, and the account's RBAC roles decide what the
tools may do:

| tool | permission |
| --- | --- |
| `vcs_projects` | `vcs.read` |
| `vcs_status` | `vcs.read` |
| `vcs_auth_info` | `vcs.read` |
| `vcs_branch_create` | `vcs.write` |
| `vcs_lock` | `vcs.write` |

`vcs.write` is not implied by `vcs.read`: granting read does not let a client
mutate a working copy. A wildcard role (`vcs.*`, or `*`) covers both.

A missing permission returns the tool result with `isError: true` rather than a
silent empty answer, so the agent can tell "not allowed" from "nothing there".

## Configuration

| var | meaning |
| --- | --- |
| `VCS_BRIDGE_URL` | public origin of the bridge, e.g. `https://vcs-bridge.example.com` |
| `VCS_BRIDGE_TOKEN` | service token the bridge accepts |

Unset either one and every tool returns `503 VCS bridge is not configured`,
rather than failing somewhere inside the call.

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
wrong place for them; the client is expected to speak to the VCS directly. Token
minting for that direct access is the next piece on this endpoint.
