# Adopting `@cloudflare/computer` 0.8.0

Decision in one line: **one `ConversationWorkspace` DO per conversation**, file tools from `createPiTools()`, container `bash` and our `exec` kept, in three phases behind one per-user flag.

> Status (2026-11-01): phase 1 and phase 2 shipped. Phase 1 (workspace DO, file tools, import/export, purge refusal, deploy guard) is 0.4.0 `25a2210`; phase 2 (exec on `WorkerJavaScriptBackend`) is `5c5a9a9`, dev smoke 12/12. Phase 3 waits on `ContainerBackend` leaving Experimental in the package README.

## 1. Where the Workspace lives

**(c) is excluded by the package.** `WorkspaceOptions.sessionId` only feeds `buildMountRegistry()` and `artifactsSessionId()` (`dist/index.js:5259`, `6240`, `6863`). The VFS is `new Database(options.storage)` + `initializeSchema()`: one namespace per DO, absolute paths, no root prefix. Per-conversation roots need one `Workspace` and backend per conversation in one DO, while `/workspace/<other>` stays readable by all.

**(b) rejected.** `Sandbox` owns a container. File tools must work when it cannot start (`wrangler dev` without Docker, an image rollback, a crashed container, CI). It would also queue every `read`/`grep` behind 30 s `exec` calls and merge two lifecycles in one class.

**(a) chosen.** New `ConversationWorkspace` DO exposing `__getWorkspaceStub()`, addressed by `sandboxName(userId, await workspaceConversation(id))` so a subagent child resolves to its parent's object. Per tool call:

| tool                   | RPCs to the workspace DO              |
| ---------------------- | ------------------------------------- |
| `read`                 | 2–3 (`stat`, `readFile`/`readChunks`) |
| `write`                | 2 (`mkdir` parent, `writeFile`)       |
| `edit`                 | 3 (`stat`, read-all, write)           |
| `ls` / `find` / `grep` | 1 (paginated `nextOffset`)            |
| `delete`               | 1                                     |

`getWorkspace()` dials once per conversation per instance; cache the `LazyWorkspaceClient` in a `Map` keyed by owner, disposed at eviction — never per call (the RPC layer never collects remote stubs).

## 2. Which tools change

`src/core/agent-runtime/workspace-tools.ts`, the docs' Pi adapter (`edit` left out of `REPLAY_SAFE`, `api.callId` and `context.abortSignal` passed, `{ output, isError }` returned):

```ts
const REPLAY_SAFE = new Set(['read', 'ls', 'find', 'grep', 'write', 'delete']);
```

`PiJSONSchema` is not TypeBox's `TSchema`; cast as `tools/exec.ts:140`.

- **Replaced:** pi's `read`, `write`, `edit`. **Added:** `ls`, `find`, `grep`, `delete`.
- **Kept:** `read_image`, `fetch_url`, `subagent`; `bash` unchanged — flagged users get `{ name: 'coding-container', tools: [createBashTool()] }` instead of `CodingTools`, via `HarnessOptions.env`.
- **`exec`:** kept in phase 1. Phase 2 hands it to `WorkerJavaScriptBackend`: same `LOADER`, same `globalOutbound: this.ctx.exports.ExecEgressGateway({ props: { conversationId } })`, so `assertEgressUrl` still decides; `onInterrupt: 'fail'` keeps "may have partially run". The gate wraps Computer's `exec` registration, answering the same `isError` text when `host.allowed()` is false, plus install/uninstall in `submit`/`onStart`.
- **Divergence:** `bash` sees the container, file tools see SQLite. `workspace-bridge.ts` mirrors `write`/`edit`/`delete` into the container (best effort) and imports on `ENOENT`; +1 RPC per mutation and per miss. **`/files` stays container-backed through phase 2:** bash, an old object's bundle and the bridge all write there, so the route never reads a store the object serving it does not write. A pre-`syncUp` sweep adds workspace paths the container lacks without overwriting one it has; a failed mirror is logged and retried there, a one-path visibility gap, not data loss.

## 3. Migration, compatibility, rollback

- First flagged run: `initializeSchema()` runs, `/workspace` is empty; old conversations have no SQLite files. Unflagged conversations run today's code.
- Import: `workspace-import.ts` reads `manifestKey(name)` (`workspaces/<name>/manifest.json`, v1), writes through `fs.writeFile` under `MAX_TOTAL_BYTES`/`MAX_FILE_BYTES`, resumes from `restore:<name>`, then writes `imported:<name>`; no manifest = empty workspace.
- Rollback is the flag (a config row) plus `wrangler rollback <id>` — **code and bindings only**: wrangler prints it "will not rollback any of the bound resources (Durable Object, D1, R2, KV, etc)", and a reverted image does not restore `/workspace`. Files come from R2: `settleWhenDone` keeps `Sandbox.syncUp`, then `workspace-export.ts` (`collectWorkspace` + `manifestKey`) adds workspace paths the container manifest lacks and rewrites the union; it never shrinks a manifest or overwrites a container path (bash may be newer).
- Phase 2 keeps that export: `bash` is still container-side, so bash-created files exist only there, and `syncUp` replaces the manifest with its own set (`sandbox.ts:843-903`). Disabling the flag is two steps: export, confirm `exported:<name>` is newer than the last run, then flip.
- The export is owed, not best-effort. `workspace-used:<name>` is written by the first flagged turn and outlives the flag and the binding; `export-pending:<name>` is written before the run can write a file (and again at settle), and deleted only by a pass with `skipped === 0` — which is also the only pass that stamps `exported:<name>` and refreshes `workspaces/exported.json`, the single summary `/api/health` reports as `workspace_exported_at` (cached ≤60s per isolate, never a per-conversation read). The settle pass runs inside `withConversation`, so a submit's import cannot race its manifest read-merge. Recovery is `onStart`: after the purge retries it drains every `export-pending:`; the next submit drains a pending left by a turn that crashed before settling. Proof for operators sits at `workspaces/<name>/exported.json` (timestamp, files added, skipped, `complete`).
- Wiring: `wrangler.jsonc` `WORKSPACE` + `{ "tag": "v2", "new_sqlite_classes": ["ConversationWorkspace"] }`; the same in `wrangler.test.jsonc` and `wrangler.dev.jsonc`, which `deploy.mjs` ships without ensure-config; `ensure-config.mjs` `REQUIRED` (it replaces `migrations`/`durable_objects` wholesale — keep `v1`); `exports.cloudflare.ts`; `Env.WORKSPACE`; `tests/worker.ts`. Never ship a version without the export while the flag can be enabled.
- Deploy proof: `workspace: Boolean(env?.WORKSPACE)` in `/api/health` and both smoke loops, plus `workspace_exported_at` (the last complete export, from `workspaces/exported.json`; null means none recorded); `deploy.mjs` gains `ensure-config` before `wrangler deploy` and `--check` (fails when `durable_objects`/`migrations` lack `WORKSPACE`/v2), wired into `ci:local`. `bindings.test.ts` covers only `wrangler.test.jsonc` (`DEPLOY_AGENT.md:7-30`: two such incidents).
- Teardown: `ConversationWorkspace.dispose()` from `purgeConversation()`/`remove()`. **`purge()` must erase it too:** `DELETE /api/account` reaches `purge()` (`account.ts:48`), which removes each R2 prefix, disposes the container, then wipes storage — the only copy of the ids naming the workspaces. It writes `purging:<id>` for every conversation (and every `workspace-used:` name) before touching anything, erases each workspace inside that conversation's chain — so an in-flight submit finishes first and a later one is refused — and aborts the wipe (`return false`, retried) on a failure, because after `deleteAll()` no name survives to retry. A conversation that used a workspace but has no `WORKSPACE` binding is a refusal (`session.workspace_binding_missing`), never a success over files nothing can reach; only SQLite's "no such table" (a fresh or already-empty object) may read as "nothing to erase". With no way to list DOs, ordering is the guarantee; `workspace.test.ts` asserts `ConversationWorkspace.stats()` is `{ files: 0 }` after a purge, the markers survive a binding-less refusal, and `DATA_RETENTION.md` gains the workspace row.
- `@cloudflare/computer` wants `zod ^4.4.3`; we install 4.3.6. Bump it.

## 4. Phases

Flag: `agent_computer_enabled` + `agent_computer_allowlist` in `src/modules/config/settings.ts` (tab `user`, group `agent_workspace`), resolved by `src/server/agent/computer-gate.ts` (`computerAllowedFor`, mirroring `exec-gate.ts`), passed as `submit({ computer })` from `messages.ts`, persisted as `computer-allowed`, replayed in `onStart`. The gate is `computerAllowedFor(...) && Boolean(env.WORKSPACE)`, logging `computer.binding_missing` once: a half-wired Worker degrades to today's tools instead of throwing.

**Phase 1 — files, no exec.** Files: `conversation-workspace.ts`, `workspace-tools.ts`, `workspace-bridge.ts`, `workspace-import.ts`, `workspace-export.ts`, plus `env.ts`, `agent-session.ts` (`computerFor`, `setComputerAllowed`, registry install, `settleWhenDone`), `settings.ts`, `computer-gate.ts`, `messages.ts`, `files.ts` (keep the container read — §2), `exports.cloudflare.ts`, `wrangler.jsonc`, `wrangler.dev.jsonc`, `ensure-config.mjs`, `deploy.mjs`, `health.ts`, both deploy workflows, `wrangler.test.jsonc`.
Tests: `tests/workspace-tools.test.ts` (node: replay map, root, order — **add it to `test:agent`, which enumerates files and omits it**), `tests/workers/workspace.test.ts` (CRUD, isolation, subagent → parent, import/export/destroy), `tests/workers/workspace-bridge.test.ts` with a recording stub: exact `writeFile` per mutation, `readFile` on a miss, and a failed mirror still returning the result (swallow-only passes with the mirror deleted). Extend `bindings.test.ts`, `subagent.test.ts` and `tests/workspace-files.test.ts` (the route's fake-sandbox suite): a bash-only file lists and reads through `/files`, lands in the R2 manifest, and survives a fresh `syncDown`. `scripts/e2e.py`: use `E2E_EMAIL`/`E2E_PASSWORD` for a pre-allowlisted account (as `smoke-exec.mjs` uses `SMOKE_*`), assert a Computer-only tool (`ls`/`delete`) in `toolCalls`, and print SKIP when the flag is off — a random account can never be allowlisted, and the old `write`/`bash cat`/`/files` step is green unflagged.
Verify: `pnpm test:workers`, `pnpm test:agent`, `pnpm cf:build`, `pnpm ci:local --containers`, `pnpm cf:deploy dev` showing `workspace: true`, `E2E_EMAIL=… E2E_PASSWORD=… python3 scripts/e2e.py <origin>`, the DEPLOY_AGENT rehearsal, and a real-container case in `tests/sandbox-worker.ts`/`scripts/verify-sandbox.mjs` (bridge write → `cat`; bash create → bridge read).

**Phase 2 — exec on the backend.** Files: `workspace-backend.ts`, `workspace-tools.ts` (`exec` gate wrapper, `exec: { 'worker-javascript': {} }`), `agent-session.ts`, delete `exec-worker.ts` once the wrapper passes; keep `workspace-export.ts` (§3) and `/files` on the container.
Tests: rewrite `tests/workers/exec-isolation.test.ts` (the loader receives our gateway), `tests/agent-exec.test.ts`; a flagged `settleWhenDone` case asserting the exact `BACKUPS` keys and bytes and a spy that fails when export is not called — the settle suites stub the sandbox (`settlement.test.ts:39,120`) and stay green otherwise; fresh-`syncDown` read-back goes to the rehearsal, not the pool; e2e exec steps. Verify: `pnpm test:workers`, `pnpm smoke:exec` (12 assertions), `pnpm ci:local`.

**Phase 3 — container backend.** `ConversationWorkspace` gains `ContainerBackend` (`scheduling_policy: "durable_object"`, a `containers` entry), `bash` and `/files` move to `workspace.runtime` (add a store marker first, so an old object is answered by the store it writes), and `workspace-bridge.ts`, `workspace-backup.ts` and the `Sandbox` file RPCs go; stop the export. Blocked until the backend leaves experimental (README status table). Verify: `pnpm verify:sandbox`, `pnpm test:workers`, `python3 scripts/e2e.py`.

## 5. Risks

1. **Subagent mapping** — a child keyed by its own id gets an empty workspace; its writes vanish from the parent. Check: a `subagent.test.ts` case asserting the child's key equals the parent's (`workspaceConversation`), e2e step 11 (`sub.txt` through the parent's `/files`).
2. **`getWorkspace` cost and stub leaks** — 2–3 round trips per `read`; a client per call accumulates on the peer. Check: `scripts/bench-workspace.mjs` recording p50/p95, `CAPNWEB_TRACK_STUBS=1` + `stubSnapshot()` soak.
3. **Storage growth** — the workspace shares the DO's ~10 GB and SQLite writes are billed. Check: `workspaceSize()` recorded as `workspace-bytes:<id>`, the `isWorkspaceFull` 1 GiB refusal, and a write past the cap refused.
4. **Deploy drift and erasure** — green deploy/purge suites prove neither the binding nor workspace deletion. Check: `workspace: true` in both smoke loops, `deploy.mjs --check`, and the extended `purge.test.ts`.

Settlement is unchanged: credits come from `usage`, not output; the export runs after `settleIfOwed` and logs failure. Keep the settle/replay suites green plus one export-failure case.

## Lanes (phase 1, parallel after L1)

| Lane            | Owns                                                                                                                                                                                                                                                                                       | Depends on      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------- |
| L1 DO + config  | `conversation-workspace.ts`, `env.ts`, `exports.cloudflare.ts`, `wrangler*.jsonc`, `ensure-config.mjs`, `deploy.mjs`, `health.ts`, deploy workflows, `tests/worker.ts`, `bindings.test.ts`                                                                                                 | —               |
| L2 tools + gate | `workspace-tools.ts`, `agent-session.ts` (install/`onStart`/`submit`), `settings.ts`, `computer-gate.ts`, `messages.ts`, `tests/workspace-tools.test.ts`                                                                                                                                   | L1 (types only) |
| L3 migration    | `workspace-import.ts`, `workspace-export.ts`, `workspace-bridge.ts`, `settleWhenDone`, `purgeConversation`/`purge`, `files.ts`                                                                                                                                                             | L1              |
| L4 proof        | `tests/workers/workspace.test.ts`, `workspace-bridge.test.ts`, `subagent.test.ts`, `workspace-files.test.ts`, `scripts/e2e.py`, `scripts/verify-sandbox.mjs`, `docs/DEPLOY_AGENT.md` §3e/§7, `docs/ARCHITECTURE.md` §5, `docs/DATA_RETENTION.md`, Excalidraw `8rRk4XUYadX` + `3FsnMDjxf8m` | L2, L3          |

Constraints: adapters are Frameworks & Drivers; no domain SDK import; no new Port (phase 3 invents the second implementation); no client file; no dependency beyond `@cloudflare/computer` and `zod`.
