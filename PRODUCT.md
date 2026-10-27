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

**External customers**: people who buy credits and use the agent on this hosted
product. They arrive with a task ("create this file", "run this command", "explain
this error") and expect to read the answer while it is being produced.

## Product Purpose

A hosted coding agent sold to customers: one conversation per session, a real sandbox
per user, tool calls that write and run code, and a transcript that survives reloads,
disconnects and redeploys. Success is a customer finishing a small piece of work
without leaving the page, seeing what it cost, and paying for it.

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
  output while a command runs. **The container has outbound internet**, so
  `npm install`, `curl` and API calls work.
- A fifth tool, `fetch_url`, renders a JavaScript page in a remote browser and
  returns Markdown — the pages `curl` cannot read. Keyless: the Browser Rendering
  binding is the credential.
- Streaming answers over SSE with reconnect (snapshot restores in-flight state),
  reasoning shown folded under "Thought process", markdown responses.
- Quotas per user counted in the object; optional per-prompt credit charging.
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

**(inferred)** Target: WCAG AA. Tokens are used everywhere, dark mode is first-class,
reduced-motion is honoured by the reveal, disclosures carry `aria-expanded` and
`aria-controls`, and every page has one `h1`. Still open: 44 px touch targets for the
small action buttons, and a keyboard pass over the transcript scroller.

## Decisions

- Audience: external customers.
- Billing: on by default, one credit per prompt.
- Deleting a **conversation** marks it removed and filters it out of the list; the rows stay.
- Deleting the **account** erases: the agent object clears its storage and each conversation's R2 prefix, then the user's rows go with it.
