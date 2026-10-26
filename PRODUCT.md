# Product

<!-- impeccable:product-schema 1 -->

> Draft written from the repository during `/impeccable init`. Facts marked
> **(inferred)** come from code and docs, not from the product owner; correct them
> and this file becomes the durable product truth.

## Platform

web

## Stack

TanStack Start (React 19, Vite 8) on Cloudflare Workers, Durable Objects and a
container-backed sandbox; D1 for product data; better-auth; shadcn/ui (Base UI,
`base-nova`); Paraglide for i18n.

## Users

**(inferred)** Developers and technical operators who already have an account on a
deployment of this product and want an agent that can act on files in a sandbox, not
just chat. They arrive with a task ("create this file", "run this command", "explain
this error") and expect to read the answer while it is being produced.

## Product Purpose

**(inferred)** A durable, self-hosted coding agent: one conversation per session, a
real sandbox per user, tool calls that write and run code, and a transcript that
survives reloads, disconnects and redeploys. Success is a user finishing a small
piece of work without leaving the page, and being able to see what it cost.

## Positioning

**(inferred)** The agent state is hosted, not the model: sessions, transcripts, tool
runs and token accounting live in a Durable Object (pi-durable), and the model is
reached through Cloudflare AI Gateway over the Workers AI binding — no stored API
key per deployment. A neighboring chat product cannot truthfully claim "your
conversation survives a deploy, and your sandbox survives the conversation".

## Capabilities

- Create, list, resume and archive conversations; each has a title, message count,
  token spend and USD cost.
- Four tools in a per-user container: `write`, `read`, `edit`, `bash`, with streamed
  output while a command runs.
- Streaming answers over SSE with reconnect (snapshot restores in-flight state),
  reasoning shown folded under "Thought process", markdown responses.
- Quotas per user counted in the object; optional per-prompt credit charging.
- Admin: audit events for session created / prompt submitted / run aborted / session
  deleted; health endpoint; usage visible per conversation.

## Constraints

- Deleting a conversation archives it; the host offers no `sessions.delete()`
  (docs/UPSTREAM.md), so data is retained.
- Billing is a fixed number of credits per prompt, off by default.
- One Durable Object per user (50 live conversations max) and one sandbox per user.

## Accessibility

**(inferred)** Target: WCAG AA. Tokens are used everywhere, dark mode is first-class,
reduced-motion is honoured by the reveal, disclosures carry `aria-expanded` and
`aria-controls`, and every page has one `h1`. Still open: 44 px touch targets for the
small action buttons, and a keyboard pass over the transcript scroller.

## Open questions

- Is the audience internal (one team's deployment) or external (customers)?
- Is credit charging meant to be on by default, and at what price per prompt?
- Does the product promise data erasure? Today it cannot (docs/DATA_RETENTION.md).
