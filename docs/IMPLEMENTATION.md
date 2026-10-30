# Implementation plan v3 — the ⓪ reliability train

Scope: 0.2.7 → next patch. ① withdrawn; ②③ deferred; ④ blocked. Every path and line below
was checked against the tree.

## 1. Verdict

Ship ⓪ as three independently deployable PRs — settlement first, the only silent money loss —
and drop ①: its APIs are not installed, and its target workspace is already isolated per
conversation.

## 2. ⓪ Defect table

| id     | symptom                                                                                                                                                                                                                     | fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | test                                                                                         |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| **A1** | `settled:` advances before the POST and the failure is swallowed (agent-session.ts:549-567); `SELF`/`AGENT_SETTLE_SECRET` are unwired, so `settleRun` returns at :544.                                                      | Write `settle-intent:{operationId}` and advance `settled:` in ONE multi-key `storage.put` (DO commits it as one transaction), so a crash cannot separate them; delete the intent only on a 2xx POST; drain intents from the alarm with backoff + deadline; on surrender delete the intent and log `agent_settle_surrendered` (those tokens are deliberately written off, because the advanced watermark means no later run replays them). Wire both bindings (ensure-config, workflows, health, smoke); inject a `SettlePort`. | Counting fake: one charge per `run_end`, none on replay, watermark frozen while a 500 holds. |
| **A4** | No idempotency: settle.ts:50-51 charges `owed - 1` against a reservation of N; `consume()`'s `{success:false}` is ignored (:66-78); `consume` takes no key and `operationId` only reaches `metadata` (billing.ts:59-60).    | Send `{operationId, watermark, reserved}`, claim uniqueness on `(userId, sessionId, watermark)` in the ledger, charge `owed - reserved`, treat `{success:false}` as 0.                                                                                                                                                                                                                                                                                                                                                         | N=0, N=5, zero balance, duplicate POST → one debit.                                          |
| **A2** | events.ts:113-117 adds `end:'error'` after the DO's own; the client keeps the last reason, resets `attempt` on `response.ok` (:119), reconnects only on rotate/lag (:124-126), and parses a 200-JSON `respErr` body as SSE. | Only the transport catch emits `error`; keep the FIRST end; require `text/event-stream`; reset `attempt` after the first frame; cap attempts and show the failure; policy moves to domain.                                                                                                                                                                                                                                                                                                                                     | Table test over `shouldReconnect`; a 200-JSON body shows an error, not a spinner.            |
| **A3** | Snapshot drops `tools`/`compactions`/`inbox`/`agent`/thinking (agent-session.ts:586-615, :649-660); `StreamFrame` cannot carry them (session.ts:143-169) though DESIGN.md:243 requires them.                                | Widen `StreamFrame`, extract `toSnapshotFrame()` into frames.ts, seed `liveThinking`, rebuild live tool slots from the snapshot.                                                                                                                                                                                                                                                                                                                                                                                               | Fixture test + a pool test that `watch()`'s first chunk equals `toSnapshotFrame(snapshot)`.  |
| **A5** | Abort's only kill is `Sandbox.running`, memory-only, so after eviction it returns 0 while the route records `aborted:true`; `exec` drops the `Context` (sandbox-env.ts:415-419, :481-485).                                  | Thread `context.abortSignal` into both exec paths and `Sandbox.exec`; delete `abort`'s `killAll` (:436-444) and its two false comments.                                                                                                                                                                                                                                                                                                                                                                                        | Abort one context: that command dies, a sibling survives.                                    |
| **A6** | `submit()` never reads `deleted:` (:364-408); a backup after `remove` re-creates the R2 prefix (removal.ts:56-73).                                                                                                          | Refuse an archived conversation in `submit`; serialize remove/settle/backup per conversation; re-check `deleted:` before every R2 write.                                                                                                                                                                                                                                                                                                                                                                                       | Remove right after `run_end` → prefix still empty.                                           |
| **G1** | `assertNoSymlink` guards read/write/stat only (sandbox.ts:406,419,437); readDirectory/mkdir/remove/rename (:442-476) skip it, and `?dir=` reaches `readDirectory` (files.ts:153).                                           | One `resolveGuarded()` for all seven.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | A symlink is refused by a listing, not just by a read.                                       |

## 3. PR-1 — A1 + A4: one settlement owner

| file                                                  | layer                | functions                                                                                                          |
| ----------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `src/core/agent-runtime/agent-session.ts`             | Frameworks & Drivers | `settleRun` (rewrite), new `enqueueSettleIntent`/`drainSettleIntents`, delete the `watch` settle caller (:617-620) |
| `src/routes/api/agent/settle.ts`                      | Interface Adapters   | `POST`: parse `{operationId, watermark, reserved}`, claim, charge `owed - reserved`                                |
| `src/server/agent/billing.ts`                         | Interface Adapters   | `chargeAgentPrompt` returns `reserved`, passes the key to `consume`                                                |
| `src/modules/credits/service.ts`                      | Use Cases            | `consume` gains an idempotency key and its claim row                                                               |
| `src/routes/api/agent/sessions/$id/messages.ts`       | Interface Adapters   | wrap charge→submit; on any throw, refund via a grant keyed by `operationId`                                        |
| `src/routes/api/health.ts`                            | Interface Adapters   | `settle: Boolean(env?.SELF && env?.AGENT_SETTLE_SECRET)`                                                           |
| `scripts/ensure-config.mjs`                           | tooling              | `services: [{binding: 'SELF', service: …}]` in `REQUIRED`                                                          |
| `.github/workflows/deploy-prod.yml`, `deploy-dev.yml` | ops                  | secret-put `AGENT_SETTLE_SECRET`; assert `settle` in the smoke list                                                |

The drain rides `Lifecycle` (agent-session.ts:125) — the alarm, never
`waitUntil`. Add an `UPGRADING.md` entry (new secret, new index). **TanStack:** no client file,
no rule.

## 4. PR-2 — A2 + A3: stream and snapshot

| file                                          | layer                | functions                                                                                                                                                    |
| --------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/modules/agent/domain/session.ts`         | Entities             | widen `StreamFrame.snapshot` to DESIGN.md:243; add slot/compaction/inbox types                                                                               |
| `src/modules/agent/domain/frames.ts`          | Entities             | `AgentView.streamError`; `toSnapshotFrame`, `shouldReconnect`, `backoffDelay`; snapshot case rebuilds tools + `liveThinking`; `end` records a terminal error |
| `src/hooks/use-agent-stream.ts`               | Interface Adapters   | `consume` keeps the first end; `connect` checks content-type, resets `attempt` after the first frame, caps attempts, writes the terminal frame               |
| `src/routes/api/agent/sessions/$id/events.ts` | Interface Adapters   | track `forwardedEnd`; `pull`/`closeWith` close without fabricating a frame                                                                                   |
| `src/core/agent-runtime/agent-session.ts`     | Frameworks & Drivers | `watch` calls `toSnapshotFrame`; add `thinkingOf` beside `assistantTextOf`                                                                                   |
| `src/routes/agent/$id.tsx`                    | Interface Adapters   | render `view.streamError` instead of an endless spinner                                                                                                      |

**TanStack:** `qk-include-dependencies` — write to the existing `agentKeys.messages(sessionId)`
entry, never a per-attempt key; `cache-invalidation` — invalidate once on a terminal end, never
per frame. The error lives in the cached `AgentView`, so a remount keeps it.

## 5. PR-3 — A5 + A6: abort and deletion

| file                                         | layer                | functions                                                                                                                 |
| -------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `src/core/agent-runtime/sandbox-env.ts`      | Frameworks & Drivers | both `exec` branches use `context.abortSignal`; delete the comment at :492-497                                            |
| `src/core/agent-runtime/sandbox.ts`          | Frameworks & Drivers | `exec`/`execStream` compose the caller signal with the timeout controller; `killAll` demoted to owner shutdown            |
| `src/core/agent-runtime/agent-session.ts`    | Frameworks & Drivers | delete `abort`'s `killAll` (:436-444); `submit` reads `deleted:`; serialize per conversation; backup re-checks `deleted:` |
| `src/core/agent-runtime/workspace-backup.ts` | Interface Adapters   | the write path takes a `deleted` predicate                                                                                |
| `src/routes/api/agent/sessions/$id/abort.ts` | Interface Adapters   | record the cancel result, not `aborted` alone                                                                             |

Tests extend `tests/abort-audit.test.ts` and `tests/removal.test.ts` (both in `test:agent`).
**TanStack:** no client file.

## 6. Later phases

- **① (withdrawn):** keep `ExecutionEnv`/`ContainerExecutionEnv`, ship only G1; re-opening ① needs a pinned dependency, a `v2` migration, mirrored configs, an R2 seed, a removal step and a storage medium.
- **②:** one stable `LOADER.get('<exec>-v1', …)` per instance, a caller-chosen env holding only a per-conversation stub (`globalOutbound`, `cpuMs` set), one egress policy shared with `fetch_url`, `LOADER` in `REQUIRED`.
- **③:** depth 1 made structural (`agent.tools.remove` plus a runtime owner refusal), child ids indexed from `conversationCreated`, subtree settled from a paged `scanConversations({ownerConversationId})` plus per-child `UsageDoc`, trace published by polling `tx.doc(LiveDoc, childId)`.

## 7. What not to do

- Never separate the intent write from the `settled:` advance (they are one transaction), never subtract a fixed 1, never ignore `consume()`'s return, never leave a surrendered intent on disk for `onStart` to retry, and never reset `attempt` on `response.ok`.
- Never let a fabricated `error` end reach the client; never settle per SSE connection.
- Never hand a loaded worker `this.env`; never kill all commands on abort.
- Never derive subtree spend from `usage()`, count only visible conversations, or reach for `PiHarness.storage()`.
- Never cite `createWorkspaceTools`/`WorkerJavaScriptBackend`/`@cloudflare/computer` before they are installed, treat a log-derived 40% as evidence, or register an agent test outside `test:agent`.

## 8. Which lens changed the plan

Lens 1 changed it most: ① names two APIs absent from `node_modules`, so it is dropped, not
re-scoped; and ③'s `subagent:` marker has no carrier in `PiSessionInfo`, so ③ records
ownership through `conversationCreated`. Lens 3 fixed the arithmetic (`owed - reserved`) and
forced A4 into A1's PR, since a durable retry without a claim doubles the bill.
