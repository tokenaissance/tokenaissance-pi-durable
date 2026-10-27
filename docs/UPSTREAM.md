# Upstream asks

Things this project needs that its dependencies do not offer yet. Each entry names
the package, what is missing, why the gap is real, and the workaround in use.

## pi-durable: `sessions.delete()`

**Package:** `@earendil-works/pi-durable` (via `agents`' `PiHarness` / `PiSessions`)

**Missing:** a way to delete a conversation.

`PiSessions` exposes `get`, `create`, `fork` and `list`; `PiSession` exposes
`submit`, `prompt`, `steer`, `wait`, `abort`, `reset`, `setModel`, `messages`,
`events`, `busy`. No `delete`. For comparison, `agents`' own session store does
have `deleteSession(id)` — but `PiHarness` does not use that store, it uses pi's.

**Why the gap is real**

- A conversation is not a row: entries, documents, document revisions, submissions,
  tasks and usage live in nine `pi_*` tables that pi creates and migrates.
- Deleting has to interact with in-flight work: withdraw queued inputs, abort the
  running task, and honour `whenBusy` semantics — decisions only the host can make.
- `list()` includes conversations owned by subagent tools, so the cascade is wider
  than "my id".
- Entries are an append-only commit log, which is what replay and checkpoints are
  built on.

**Workaround in use:** archive. `AgentSession.remove()` writes `deleted:<id>` into
the object's key-value storage and `list()` filters those ids out. The conversation
leaves the UI (and the delete audit event fires), but **its transcript stays in the
object's SQLite**.

**Consequence to keep honest:** the UI must not claim the data is gone. The confirm
dialog says the session leaves the list and the transcript remains
(`settings.agent.delete_hint`), and `docs/DEPLOY_AGENT.md` repeats it.

**Retention consequence:** a deleted conversation's rows live indefinitely, and the
live-conversation cap (`MAX_LIVE_CONVERSATIONS`) is the only bound on growth. See
`docs/DATA_RETENTION.md` for the store-by-store picture and the purge options.

**Account deletion does cover the object — through the object, not through D1.**
`DELETE /api/account` asks the `AgentSession` object to erase itself first
(`purge`: every conversation's R2 prefix, then `ctx.storage.deleteAll()`, which takes
pi's `pi_*` tables and the object's own keys with it) and only then deletes the rows
that name the user. It refuses while a conversation is running, and a retried deletion
succeeds — after the first wipe the open harness finds no `pi_conversations` table, and
`purge` treats that as already erased.

That order is not a preference. `wrangler d1` cannot reach Durable Object storage, and
deleting the user row alone (the manual procedure in `docs/DEPLOY_AGENT.md`) leaves the
transcripts behind — which is exactly what was observed while cleaning up the
deployment's test accounts: `user`, `session` and `account` at zero, sign-in answering
401, and the object's `pi_*` tables untouched.

So "delete my account" is **an erasure**, and "delete this conversation" is still an
archive. If a compliance requirement asks for the second, this deployment cannot meet
it until one of the two purge paths in `docs/DATA_RETENTION.md` exists.

**What would let us retire the workaround**

```ts
sessions.delete(id: string): Promise<boolean>   // or
harness.deleteConversation(id, context): Promise<"deleted" | "not_found">
```

It must settle or reject the conversation's live tasks rather than leaving them
running against deleted rows.
