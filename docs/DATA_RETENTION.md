# Data retention

What this deployment stores, what grows, what bounds it, and what is still owed.

## Where the data lives

| Store                                                     | Contents                                                                                         | Grows with                                  |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| D1 `pi-durable-db`                                        | users, sessions, accounts, config, credits, orders, audit `user_event`                           | users, purchases, events                    |
| Durable Object `AgentSession` (per user)                  | pi's nine `pi_*` tables: conversations, entries, documents, revisions, submissions, tasks, usage | **conversations × turns**, tool output size |
| Durable Object `ConversationWorkspace` (per conversation) | phase-1 file tools' files, in that object's own SQLite under `/workspace`                        | tool use, sharing the DO's ~10 GB           |
| Durable Object key-value                                  | `created:<id>`, `deleted:<id>`, `purge-pending:<id>`, `usage:<id>`                               | conversations (bytes each)                  |
| Cloudflare Logs                                           | request metadata + agent JSON lines (`scope=agent`)                                              | requests, retention set by the plan         |
| Container `/workspace`                                    | files the tools wrote                                                                            | tool use, until the container is recycled   |
| R2 `tokenaissance-workspaces`                             | the same files, copied out after each run and back before the next one                           | conversations × workspace, 50 MB per one    |

The agent is the only unbounded one that matters: pi's tables keep every entry and
every tool output. The workspace is bounded: 50 MB per conversation in R2, gone from the
container's disk when the container is recycled, and the phase-1 SQLite workspace refuses
a submit past **1 GiB** per conversation (it shares the Durable Object's ~10 GB).

## What bounds it today

1. **Conversation cap** — `MAX_LIVE_CONVERSATIONS = 50`
   (`src/modules/agent/domain/limits.ts`). `create()` refuses past the cap with a
   message telling the user to delete one. This is a hard stop, not silent pruning:
   the system never deletes a user's conversation on its own.
2. **Tool output** — pi truncates at its own limits (50 KB / 2000 lines per result),
   so one tool call cannot store an unbounded blob.
3. **Exec timeout** — 30 s per command (`DEFAULT_EXEC_TIMEOUT_MS`), so a runaway
   process cannot fill the workspace indefinitely.
4. **Archive** — deleting a conversation removes it from the list and from the
   user's active count, which returns the cap slot.

## Deleting one conversation, and deleting the account

**One conversation: archive, not erase.** The host has no delete for it (see
`docs/UPSTREAM.md`), so `DELETE /api/agent/sessions/:id` marks the conversation
deleted and deletes its R2 prefix; pi's rows stay. The retention window for a
removed conversation's **transcript** is therefore **indefinite**.

Removal is three states, not a boolean: `live → deleting → gone`. `deleted:<id>` is
the tombstone and exists in both non-live states; `purge-pending:<id>` records the
teardown still owed. The two are written in one storage write, so a crash cannot hide
a conversation with nothing recording that its R2 prefix is still there. `onStart`
retries every pending intent, and the intent is cleared — `deleting → gone` — only
when the prefix delete and the container dispose both succeeded. Reads refuse a
tombstone: `messages`, `pending` and `events` throw `ArchivedConversationError` at the
object, and a submit answers 410.

**The account: erased.** `DELETE /api/account` is the path that actually removes
things, and it runs in this order:

1. the agent object (`AgentSession.purge`) first disposes every conversation's
   `ConversationWorkspace` (`ws:<userId>:<conversationId>`); `ConversationWorkspace.dispose()`
   closes the `Workspace` and calls `deleteAll()` on that object's **own** storage. Only
   then does it delete every conversation's R2 prefix, dispose the container, and clear
   its own storage — pi's nine tables, the
   `created:`/`deleted:`/`purge-pending:`/`usage:` keys, all of it. It refuses while
   a conversation is running. A failed workspace dispose aborts the purge **before** its
   own `deleteAll()`, because after that wipe no id survives to reach the workspace
   object; the ids are still there, so the account deletion can be retried.
2. the database rows that name the user are deleted (`src/modules/account/service.ts`),
   the `user` row last.

The same dispose runs first when one conversation is removed: a failure leaves the
`deleted:<id>` tombstone and `purge-pending:<id>` intent on disk, and `onStart` retries
the teardown.

The order is the point: the R2 prefixes are named from conversation ids that only
the object knows, so wiping the database first would leave the files behind with
nothing left to name them. A retried deletion still succeeds — `purge` treats an
already-empty object as nothing to enumerate rather than failing, which matters
because the step that can fail is the second one.

Two things this does not reach:

- a conversation's pi rows when only that conversation is removed (see above);
- anything outside this deployment — Cloudflare Logs keep the request metadata for
  the plan's retention period, and that is set in the dashboard.

So:

- the retention window for a _removed_ conversation's **transcript** is
  **indefinite** today;
- a user who asks to delete **one conversation** cannot be fully served: product copy
  must say "removed from your list", never "erased";
- a user who asks to delete their **account** can be: the account endpoint erases
  the object and the rows, and that is the honest answer to "delete my data".

**The workspace survives a restart, in R2.** The container disk is still ephemeral, but the
workspace is copied to the `tokenaissance-workspaces` bucket after each run and copied back
before the next one (`Sandbox.syncUp` / `syncDown`, wired into `AgentSession.submit` and
`settleWhenDone`). Measured on dev (session 7): write `notes/state.txt`, destroy the
container, restore → `files: 1, bytes: 19`, then `cat notes/state.txt` →
`kept-across-restart`.

What that means in practice:

- files survive sleep, redeploys and image changes — snapshots would not (they are bound to
  the image they were taken from), and FUSE over R2 cannot run the `npm install` an agent
  does constantly;
- dependency and cache directories (`node_modules`, `.git`, `.cache`, …) are **not** copied:
  they are rebuilt by the command that needs them and would dominate every sync;
- one conversation keeps at most 50 MB, 10 MB per file; anything skipped is reported by the
  sync rather than dropped silently;
- **nothing in the bucket expires on its own.** The only lifecycle rule is the default one
  that aborts incomplete multipart uploads after 7 days; there is no object-expiration
  rule. A backup lives until `removeBackup` or `purge` deletes it, which is why the
  retention answer above is "indefinite" rather than "as long as the platform keeps it";
- an empty workspace never overwrites an existing backup — that guard exists because it
  happened once, on a run whose restore had failed, and the only copy was gone;
- removing a conversation deletes its backup prefix before the sandbox is disposed.

**The disk is temporary by platform; the backup is what makes the files last.** A
container's disk is ephemeral: "when a Container instance goes to sleep, the next time it
starts, it uses a fresh disk from the container image" ([Lifecycle of a
Container](https://developers.cloudflare.com/containers/concepts/architecture/)). One
container per conversation does not change that — it only means the files belong to one
transcript while the instance lives. What carries them past a sleep, a redeploy or an
image change is the R2 copy described above, taken at `run_end` and restored before the
next prompt. A snapshot would not do it: snapshots are bound to the image they were taken
from, and a FUSE mount over R2 cannot run the `npm install` an agent does constantly.
Nothing is restored on wake by itself — a workspace nobody writes to again is never
pulled back into a container.

**The teardown is three steps, in this order** (`src/core/agent-runtime/removal.ts`, with
a test that pins the order): mark the conversation deleted, delete its R2 prefix
(`workspaces/<userId>:<sessionId>/`), then dispose the container — stop it and clear the object's
storage. Measured on dev (session 38): the container reports `running: true` before the
removal and `running: false` after.

The order is not cosmetic. Disposing first would leave the R2 prefix behind, and the next
prompt that reused the id would restore the files of a deleted conversation. There is no
`rm -rf` of the tree and no `workspaceRemoved` flag: the container disk is ephemeral, so
stopping the container discards it (measured: write a file, `destroy`, restart → `File
not found`), and deleting the tree first would start a stopped container just to delete
what is about to be thrown away.

Each step is allowed to fail without keeping the conversation on the list. The marker is
written first, so a removal whose backup delete or container stop fails still disappears
from the user's list. A step that rejects keeps the `purge-pending:` intent on disk, and the
next start retries it: a failed **backup delete** logs `session.backup_remove_failed`, a
rejected **dispose()** logs `session.sandbox_dispose_failed`. The container stop inside
`dispose()` is deliberately different: `Sandbox.dispose()` swallows a `container.destroy()`
that throws, because an unreachable container must not leave the conversation undeletable —
so `dispose()` resolving does not prove the container stopped.
`session.sandbox_dispose_failed` therefore covers only a rejected `dispose()` (in practice,
the storage wipe), and a container the platform could not stop is not retried through
`purge-pending:`: the platform reaps it with the object, and its disk is ephemeral anyway.

To close the transcript gap above, two ways, in order of preference:

1. **Wait for `sessions.delete()` upstream** and call it from `AgentSession.remove`.
2. **Schema-versioned purge** — check that pi's schema version matches, confirm no
   live task owns the conversation, then delete across the nine tables in dependency
   order inside one transaction. Only with a test that a replayed snapshot afterwards
   is empty rather than partially resurrected.

## Before a compliance commitment

- Set a retention period for Cloudflare Logs (dashboard → Workers → Logs), because
  the default is plan-dependent.
- Decide a policy for archived conversations: keep forever, or purge after N days
  once the upstream delete exists.
- Container workspaces are ephemeral by design; do not store anything a user must
  keep there.
