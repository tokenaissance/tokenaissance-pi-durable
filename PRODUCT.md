# Product

<!-- impeccable:product-schema 1 -->

> Product truth. The owner answered positioning, accessibility, platform and
> audience; those answers are commitments, written as such. Everything else —
> stack, capabilities, constraints, and every "what exists today" below — was
> read from the code at this commit, not from the owner.

## Platform

web, including mobile browsers: the conversation surface is laid out down to
320 px and holds a 44 px touch floor below `sm` (docs/evidence/README.md), with
the exceptions listed under Accessibility. MCP is a supported surface too, as
two machine-only endpoints — `Authorization: Bearer`, never cookies:

- `/api/admin/agent/mcp` (`src/server/admin/mcp.ts`) is the deployment's own MCP
  server for outside clients; `/admin/agent` prints the `claude mcp add` and
  `mcp.json` snippets that point a client at it.
- `/api/mcp/vcs` (`src/server/vcs/mcp.ts`) hands out version-control credentials
  (docs/vcs-mcp.md).

A native shell is anticipated and not built: there is no native client in this
repository, and nothing here is an app-store build.

## Stack

TanStack Start (React 19, Vite 8) on Cloudflare Workers, Durable Objects and a
container-backed sandbox; D1 for product data; better-auth; shadcn/ui (Base UI,
`base-nova`); Paraglide for i18n.

## Users

**External paying customers**: people who buy credits and use the agent on this
hosted product. They arrive with a task ("create this file", "run this command",
"explain this error") and expect to read the answer while it is being produced.

**Self-hosters and developers building on it**: the repository deploys as it
stands — a Node server, or Cloudflare Workers with D1 or Postgres via Hyperdrive
(`pnpm cf:deploy`, docs/DEPLOY_AGENT.md, `wrangler.example.jsonc`, `Dockerfile`)
— and it exposes what someone building on it needs: agent service accounts whose
RBAC roles decide what they may call, an OpenAPI document of those operations,
and the MCP endpoints above (docs/admin-agent.md).

The second audience is not a footnote, and it decides the voice: documentation is
read by someone who has the repository open and will deploy it themselves. Setup,
configuration and MCP walkthroughs are written for that reader; the product UI is
written for the customer, who never sees any of it.

## Product Purpose

A hosted coding agent sold to customers: one conversation per session, a real sandbox
per user, tool calls that write and run code, and a transcript that survives reloads,
disconnects and redeploys. Success is a customer finishing a small piece of work
without leaving the page, seeing what it cost, and paying for it.

## Positioning

**Direction: large-scale multi-agent, multi-person distributed collaboration
under version control.** The repository is part-way there, and which part
matters:

- **Shipped — version control as a credential.** `/api/mcp/vcs` runs on dev: a
  caller with an agent key and the `vcs.auth` permission receives a short-lived
  RS256 token this Worker signs, which the VCS verifies against
  `/.well-known/jwks.json`; `vcs_health` reports edge, bridge and VCS separately.
  `tests/vcs-mcp.test.ts` covers the signature and permission, `pnpm rbac:init`
  seeds `vcs.auth`, and the dev deploy wires the bridge from repository secrets.
  The Worker never touches a repository: `clone` and `push` do not cross it — the
  agent's client speaks to the VCS directly with that token (docs/vcs-mcp.md).
- **Building — the VCS behind that bridge.** The bridge and the VCS it fronts are
  separate deployments. The dev workflow wires them; the production workflow has
  no equivalent step, and the VCS's own production state is not visible from this
  repository.
- **Shipped, in miniature — branching.** A conversation forks from a checkpoint
  (`forkSession`, `src/modules/agent/use-cases/fork-session.ts`), and a fork is
  still one person's conversation.
- **Not built — the multi-agent and multi-person half.** One agent per
  conversation: no subagent tool, no agent-to-agent path. Nothing is shared
  between people: a conversation belongs to one user, the Durable Object holds one
  user's conversations, and the sandbox is addressed `<userId>:<conversationId>`.
  No organisation, team or shared workspace appears in the schema.
- **The floor it stands on.** Sessions, transcripts, tool runs and token
  accounting live in a Durable Object (pi-durable), and the model is reached
  through Cloudflare AI Gateway over the Workers AI binding, with no stored API
  key per deployment. That is why one person's work survives a reload, a
  disconnect and a redeploy. It is per-user by construction, which is the exact
  thing that has to change before two people can share one.

## Capabilities

- Create, list, resume and archive conversations; each has a title, message count,
  token spend and USD cost.
- Four tools in a per-conversation container: `write`, `read`, `edit`, `bash`, with
  streamed output while a command runs. **The container has outbound internet**, so
  `npm install`, `curl` and API calls work.
- A fifth tool, `fetch_url`, renders a JavaScript page in a remote browser and
  returns Markdown — the pages `curl` cannot read. Keyless: the Browser Rendering
  binding is the credential.
- A sixth tool, `read_image`, hands a raster image to the model as image content, which
  is what makes "show me the picture" answerable without printing bytes. `read` (text)
  refuses binary files and points here.
- A read-only workspace browser: a list of what the agent wrote, raster previews, and a
  download for any file — the transcript only shows what the agent chose to preview.
- Streaming answers over SSE with reconnect (snapshot restores in-flight state),
  reasoning shown folded under "Thought process", markdown responses.
- Quotas per user counted in the object; prompt charging is on by default — one credit is
  reserved when a prompt is accepted, and the run then settles on the tokens it spent, with
  an explicitly configured price of `0` making it free.
- Admin: audit events for session created / prompt submitted / run aborted / session
  deleted; health endpoint; usage visible per conversation.

## Constraints

- **Deleting a conversation marks it removed and filters it out of the list.** The
  product does not promise deletion of one conversation: the rows stay in the object's
  own storage (docs/DATA_RETENTION.md, docs/UPSTREAM.md). Copy and support answers say
  "removed from your list", never "deleted".
- **Deleting an account does promise erasure**, and delivers it: `DELETE /api/account`
  clears the agent object's storage (pi's tables included) and every conversation's R2
  prefix, then deletes the user's rows. It refuses while a conversation is running.
- **Billing is metered by tokens.** One credit is reserved when a prompt is accepted,
  then the run settles on what it actually spent: `agent_credits_per_1k_tokens`
  credits per 1,000 tokens, rounded up, minimum one per prompt. A run that exhausts
  the balance is charged what is left and recorded as a shortfall; the work already
  delivered is never cut off.
- **New accounts receive 10 welcome credits** (`initial_credits_*`), enough to try
  the agent ten times before buying. Without them a fresh account would meet a 402
  on its first prompt.
- One Durable Object per user (50 live conversations max) and one sandbox per **conversation**, addressed `<userId>:<conversationId>`.

## Accessibility

**WCAG AA is a commitment, not an aspiration.**

In place: design tokens drive colour, spacing and type (DESIGN.md); dark mode is
a first-class palette, not an inversion; the reveal honours
`prefers-reduced-motion`; disclosures carry `aria-expanded` and `aria-controls`;
each page has one `h1`; controls are 44 px on touch below `sm`.

Still open — one measured, one unverified — and not to be lost while other work
lands:

- **A keyboard pass over the transcript scroller.** The viewport is focusable —
  the message-scroller primitive gives it `role="region"`, a label, `tabIndex`
  and a key handler — but no keyboard run is recorded: docs/evidence/README.md
  holds pointer, scroll and touch measurements only.
- **Controls under 44 px on touch.** The workspace file-download link renders at
  32 px: in `src/components/agent/workspace-sheet.tsx` it is `size-8` with no
  `sm:` counterpart, so a phone gets 32 px as well.

## Decisions

- Audience: external paying customers, plus self-hosters and developers building
  on it.
- Positioning: the direction is large-scale multi-agent, multi-person distributed
  collaboration under version control; the version-control credential is the part
  that ships, and its VCS side is not in production yet.
- Platform: web including mobile browsers, plus MCP; a native shell is
  anticipated, not built.
- Accessibility: WCAG AA is committed, not aspirational.
- Billing: on by default, one credit per prompt.
- Deleting a **conversation** marks it removed and filters it out of the list; the rows stay.
- Deleting the **account** erases: the agent object clears its storage and each conversation's R2 prefix, then the user's rows go with it.
