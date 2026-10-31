# 100-round review: settlement train

One hundred review rounds over the uncommitted reliability train: 12 areas × 12 lenses,
batched ten at a time, each reviewer read-only and limited to three evidence-backed
findings. **270 findings**: 21 blocker, 193 major, 56 minor. Clustered below by root
cause; a cluster counts once however many lenses hit it.

## Clusters

| #   | Cluster                                                           | Severity | Rounds | State                                                                                                                                                       |
| --- | ----------------------------------------------------------------- | -------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Ledger keys were global and client-chosen                         | P0       | 11     | **fixed** — keys are `agent_{prompt,settle,refund}:<userId>:…`                                                                                              |
| 2   | A refund could fire without a debit of its own                    | P0       | 8      | **fixed** — `revoke` reverses the named debit's grants; the debit row is the claim                                                                          |
| 3   | A replayed settlement is re-priced from the live balance          | P0       | 8      | **fixed** — replay echoes the plan in the row's metadata; zero-charge marker for shortfalls                                                                 |
| 4   | Watermark baseline is wrong on fork/reset; read-modify-write race | P0       | 9      | **fixed** — fork seeds inherited tokens, reset rebases, settlement serialized per conversation                                                              |
| 5   | A charge and a backup can vanish with the isolate                 | P0       | 5      | **fixed** — `settle-pending:` written before `waitUntil`, reconciled on `onStart`; backup in `try/finally`                                                  |
| 6   | The deploy is green with settlement switched off                  | P0       | 11     | **fixed** — secret in both workflows, `settle` in both smoke loops, test secret                                                                             |
| 7   | Restore/backup can lose data                                      | P0       | 5      | **fixed** — a list error fails the restore, a watermark resumes it, R2 delete is paged                                                                      |
| 8   | Files route has no owner check, quota, or restore                 | P1       | 6      | **fixed** — owner probe before the sandbox, restore before read, 50 MiB upload quota                                                                        |
| 9   | SSE idle streams never rotate; a deploy detaches viewers          | P1       | 5      | **fixed** — 15s keepalive, 5 min idle rotate, `host_lost`/`retired` reconnect                                                                               |
| 10  | Client submit/cache/reducer edges                                 | P1       | 10     | **fixed** — operationId persisted, transcript aborted on unmount, terminal end clears `running`                                                             |
| 11  | The "free" billing contract is implicit                           | P1       | 8      | **fixed** — only an explicit `0` is free; unset/invalid warns and charges the default `1`                                                                   |
| 12  | Removal/tombstone/purge edges                                     | P1       | 5      | **fixed** — reads refused on a tombstone; `purge-pending:` retried on start; remove is three-state                                                          |
| 13  | Port contracts lie (result shapes, missing `implements`)          | P2       | 10     | **fixed** — discriminated `SettlePort.post`; adapters declare `implements`; closed `QuotaKind`                                                              |
| 14  | Tests do not gate the money path                                  | P2       | 16     | **fixed** — `ci.yml` runs `pnpm test:money` as its own named step, before the build                                                                         |
| 15  | Docs contradict the shipped key/state                             | P2       | 12     | **fixed** — the 0.3.0 doc pass re-checked routes, exec's gate/status, HTTP codes, billing default, dispose and the workspace limits; keys are tenant-scoped |
| 16  | Exec invents success/cancel semantics                             | P2       | 3      | **fixed** — exit code read from `process.exitCode`; result carries `status`; cancel is 130/"Command cancelled", never 124; stderr streamed and tagged       |

## What the reviewers got wrong

- "A later settlement re-covers the unaccepted range" — `settled:` advances in the same
  multi-key put as the intent, so the next delta starts at the new total.
- "Price `tokens − watermark`" — `tokens` is already the delta; subtracting again
  undercharges every run.
- "A replay debits twice" — the unique `transaction_no` blocks it; the defect is a
  phantom shortfall and a false `charged`.
- "`fork` before prompting yields an empty 1970 conversation" — `sessions.fork` throws
  when the parent has no entries, so the state is unreachable.
- "`remove('never-created')` returns false" — it returns `true`; the port doc is
  inverted, not the code.

## The one thing 100 rounds caught that 10 did not

**Cluster 1.** The ten-lens pass reviewed the settlement arithmetic and the idempotency
mechanism; it never asked who chooses the key. `operationId` comes from the client, and
`agent_settle:<op>` without a tenant prefix means one customer's id can collide with
another's — the second attempt reads as `duplicate:true` and the run is free.
