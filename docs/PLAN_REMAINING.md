# Remaining work — 0.3.0

Baseline `27acf97`, v0.2.7, dev `07658f0a`. ⓪ is done (REVIEW_100 1–13 and 16 fixed; 14
fixed by `ci.yml`'s money step), ① withdrawn, ② shipped **and registered** (`setExecAllowed`
→ `tools/exec.ts`), ③ deferred, ④ blocked.

## Lanes

| Lane | Owns (disjoint files)                                                                | Items          | Order             |
| ---- | ------------------------------------------------------------------------------------ | -------------- | ----------------- |
| A    | `docs/*` named in A1–A2, A4–A5, `PRODUCT.md`                                         | A1, A2, A4, A5 | parallel          |
| B    | new `session-errors.ts`, 6 files, `session-gateway.ts`, new test                     | B1             | parallel          |
| C    | `agent-session.ts`, `tests/workers/settlement.test.ts`                               | C1             | parallel          |
| D    | `tools/subagent.ts`, `tests/agent-runtime.test.ts`                                   | D1             | parallel          |
| E    | new `smoke-exec.mjs`, `package.json`, `CHANGELOG.md`, 2 workflows, `DEPLOY_AGENT.md` | E1, A3, E2, E3 | serial, after A–D |

**Sequential:** B → E1 (registers B's test); C/D → E2; E1 → A3 → E3's preflight → E2 (tag)
→ E3's deploy. A3 leaves A (it cites E1's script); E1/E2 share `package.json`.

## Items

**A1 · DESIGN §11, §9.3** — Why: §11 lists `/prompt`, `/steer`, `/model`, `/reset` and
`/fork` (`DESIGN.md:394`), none routed (`$id/` has abort/events/files/index/messages;
`routeTree.gen.ts` has no fork), omits `/files`; §9.3's `enableInternet: false`
contradicts `sandbox.ts:169`, and its `cwd` is `/workspace/${sessionId}` though
`workspaceDir()` returns `/workspace` (`sandbox.ts:199-200`).
Files: `docs/DESIGN.md`. Test: each `:sid/...` row has a file under `$id/`; fork row gone
(§11.1: object method, tests only); cwd `/workspace`.
Cmd: `grep -nE 'sessions/:sid/(prompt|steer|model|reset|fork)|enableInternet: false|/workspace/\$\{sessionId\}' docs/DESIGN.md` → empty.

**A2 · ARCHITECTURE §2.1, §8** — Why: line 189 still says **"`exec` 还没有工具"**; the status
row documents `200` for `model`/`reset` and omits `402 insufficient_credits`
(`messages.ts:104-108`), while its `429` is the non-envelope limiter exception
(`limits.ts:77-91`) that must stay. `410`/`413` are unreachable while
`messages.ts:176,184` match `instanceof` across DO RPC; B1 fixes that.
Files: `docs/ARCHITECTURE.md`. Test: paragraph names the tool and gate;
row names 202/200/400/401/402/404/410/413/429, keeps 429, names 402's `reason`; 410/413
after B1.
Cmd: `grep -nE '还没有工具|model/reset' docs/ARCHITECTURE.md`; `grep -q '402' docs/ARCHITECTURE.md || echo 'missing 402'`.

**A3 · DEPLOY_AGENT §8c, §7, §3d, §5** — Why: the health sample omits
`service/version/time/browser/backups/settle/egress`; §7 calls quotas per-isolate though
`claimQuota` is primary; the alert row calls 30 s "the exec timeout", but 30 s is the
sandbox command timeout (`DEFAULT_EXEC_TIMEOUT_MS`, `sandbox.ts:65,420`) and 10 s is the
loaded worker's CPU cap (`MAX_CPU_MS`, `exec-worker.ts:54`) — name which exec. §3d/§5 still
end in a manual check (`DEPLOY_AGENT.md:589-593`) instead of E1's script.
Files: `docs/DEPLOY_AGENT.md`. Test: sample keys; quota text names object claim and
fallback; both timeouts named; manual check points at
`scripts/smoke-exec.mjs`.
Cmd: `for k in service version time browser backups settle egress; do awk '/^## 8c/,/^## 9\./' docs/DEPLOY_AGENT.md | grep -q "\"$k\"" || echo "missing $k"; done` → empty.

**A4 · records and the ④ gate** — Why: REVIEW recommends a `ToolRuntime` port that
correction 4 deletes; REVIEW_100 cluster 14 still reads "open"; IMPLEMENTATION says ②'s
"tool not registered", contradicting §6, and leaves ④ blocked unconditionally.
Files: `docs/REVIEW.md`, `docs/REVIEW_100.md`, `docs/IMPLEMENTATION.md`. Test: ToolRuntime
block gone; 14 fixed, 15 re-checked; ② shipped, 0.2.7 → 0.3.0; §6 records the gate —
revisit only when `files.ts` needs no container, `submit` needs no
`syncDown`/`workspaceBytes` with `SANDBOX` unbound, a text-only worker test passes with
`SANDBOX` unset, and exec's workspace tools are container-backed.
Cmd: `grep -n 'ToolRuntime' docs/REVIEW.md; grep -n 'open —' docs/REVIEW_100.md; grep -n 'tool not registered' docs/IMPLEMENTATION.md`.

**A5 · PRODUCT billing, DATA_RETENTION dispose** — Why: "optional per-prompt credit
charging" hides that charging is on by default and settled on tokens; DATA_RETENTION
promises a retry via `purge-pending:`, but `dispose()` swallows `destroy()` then
`deleteAll()` — no retry, no log.
Files: `PRODUCT.md`, `docs/DATA_RETENTION.md`. Test: one sentence states reservation + token
settlement + `0` = free; retention says the swallow is deliberate,
`session.sandbox_dispose_failed` covers only a rejected `dispose()`, and the platform reaps
the container. **No code.**
Cmd: `grep -n 'per-prompt' PRODUCT.md` → empty; read `dispose()` against the doc.

**B1 · child ids answer like unknown ids on every path** — Why: `watch()` throws
`SubagentConversationError` and `events.ts:107` has no `try/catch`, so a child id is a 500;
other routes return `respErr(error.message)` (child: "belongs to a subagent"; unknown:
`Unknown pi session`), so child ids are enumerable. `instanceof` (`session-gateway.ts:83`)
checks an error thrown inside the DO and crossing RPC, which drops prototypes, so it never
matches; the same `messages.ts:176,184` pattern kills 410/413, and DELETE tombstones an
unknown id (200 `{removed:true}`).
Files: new `session-errors.ts` with `conversationNotFound()`, `isUnknownConversation()`
matching `name`/message (never `instanceof`), `sessionErrorResponse()`, `startWatch()`;
`messages.ts`, `abort.ts`, `$id/index.ts`, `events.ts` use it (DELETE 404s unknown before
`remove()`); `files.ts` and `session-gateway.ts` reuse.
Contract: all six paths return
`404 {code:-1,message:"Conversation not found",data:{reason:"not_found"}}`.
Test: drive exported route handlers with a fake gateway throwing a plain `Error` named
`SubagentConversationError` vs `Unknown pi session`; `events` through `startWatch`; generic
error 500. A named plain error proves `instanceof` is gone; a `tests/workers/` case asserts
`conversationBelongsTo(user, childId) === false` through a real `env.SESSION` stub.
Cmd: `pnpm test:agent`.

**C1 · seed the watermark at submit, not only at fork/reset** — Why: `settleIfOwed` reads
`settled:` with `?? 0`; a conversation created before the key existed has no baseline, so its
next run bills the whole transcript.
Files: `agent-session.ts` — private `seedSettledBaseline(sessionId)`, called in `submit`'s
`withConversation` **before** `harness.submit`: if absent, write the current
`subtreeTotalTokens` (child history not re-billed) and log
`session.settled_baseline_seeded` when > 0; a fresh conversation seeds 0.
Test: `tests/workers/settlement.test.ts` drives `submit`, not the private seam: stub
`harness.submit` to record `settled:conv` at call time (900 proves the seed runs first) and
capture the `ctx.waitUntil` promise (`agent-session.ts:939-951`); await it, assert one post
of 100 and `settled`=1000. A child `pi.usage` doc distinguishes subtree from parent-only
usage; empty → 0 is the control.
Cmd: `pnpm test:workers`.

**D1 · give the timeout a seam and a test** — Why: `withTimeout` races a hard-coded 120 s
and no test reaches the rejection; `execute` catches `SubagentTimeoutError`, stops the child and returns `errorResult`
(`subagent.ts:220-232`), invisible to a helper test.
Files: `tools/subagent.ts` — `createSubagentTool(host, { timeoutMs = SUBAGENT_TIMEOUT_MS })`
passed to `withTimeout` and `new SubagentTimeoutError(timeoutMs)` (message names the actual
budget; ms below 1 s); `tests/agent-runtime.test.ts` — with a never-resolving `wait` and an
`abort` spy, `execute` resolves with `isError: true`, aborts once, and names 5 ms; a
resolving wait wins. Delete the catch to see red.
Cmd: `node --import ./tests/stubs/register.mjs --import tsx --test tests/agent-runtime.test.ts`.

**E1 · `scripts/smoke-exec.mjs`** — Why: no test proves exec through the real `LOADER`, the
`EGRESS` route, `cpuMs`, or the pi transaction edge the worker tests stub; only a deployed
Worker has a real `LOADER`; CI never runs this.
Files: `scripts/smoke-exec.mjs`; `package.json` (`smoke:exec`, B's test in `test:agent`).
Checks: `1+1` → `"output":2`; `fetch https://example.com` → 200;
`fetch http://169.254.169.254/` → `blocked`; `while(true){}` ends within 2×
`DEFAULT_CPU_MS` (`exec-worker.ts:52`, cap 10 s) with the CPU-exceeded text and the session
answers again; a `subagent` prompt's answer carries `details.childId`, and the child's
`sub.txt` reads through the parent's `/files?path=sub.txt` (proves the shared container;
`workspaceConversation` has no test). No tool chosen = inconclusive, retry. Record version
id and elapsed ms in DESIGN's ledger. Require `egress:true`.
Cmd: allowlist one account, then
`SMOKE_EMAIL=… SMOKE_PASSWORD=… node scripts/smoke-exec.mjs https://dev-new.tokenaissance.com`.

**E2 · 0.2.7 → 0.3.0** — Why: exec, subagent and the reliability train postdate the last tag; `[Unreleased]` names only exec.
Files: `package.json`, `CHANGELOG.md` — `[0.3.0] - 2026-10-31` with exec, subagent, and
`v0.2.7..HEAD` fixes. Test: section matches `git log v0.2.7..HEAD`; version 0.3.0;
tagged commit contains E3's preflight and E1's scripts.
Cmd: `git push origin HEAD:dev`, then `node -p "require('./package.json').version"`, then
`git tag -a v0.3.0 -m "0.3.0" && git push origin v0.3.0`. A tag push never moves `dev`, the
default branch (23 behind).

**E3 · production deploy and the environment secret** — Why: the workflows reference
`AGENT_EGRESS_SECRET`/`AGENT_SETTLE_SECRET`, but a missing environment secret is silent until
the post-deploy smoke. A dispatch without `--ref` checks out
`dev`, whose workflow checks six keys and tree lacks `tools/exec.ts`.
Files: `deploy-prod.yml`, `deploy-dev.yml` — a preflight that exits non-zero when either
value is empty, before any `wrangler secret put`, landed before E2's tag. Test: the preflight
fails empty; with values, health shows `settle` and `egress` true and a new `version` id.
Cmd: `gh secret list --env production` (both),
`gh workflow run deploy-prod.yml --ref v0.3.0 -f confirm=deploy`,
`curl -s https://new.tokenaissance.com/api/health`.

## Deliberate non-items

- **`connect()` is not governed by `globalOutbound`** — not fixable in code, not provable
  locally. E1 covers `fetch`; the socket audit is a manual dev run recorded in §3d. If
  reachable, document it as residual risk or leave `exec` off.
- **③** stays deferred: it needs `agent.tools.remove`, a per-child settlement owner, and a
  subscription to `conversationCreated` — the hook exists
  (`@earendil-works/pi-durable@1.1.0` `dist/harness/types.d.ts:403`) but nothing subscribes;
  paged subtree settlement is not missing (`subtreeTotalTokens`, `agent-session.ts:1244-1271`).
