# 100-round review: settlement train

One hundred review rounds over the uncommitted reliability train: 12 areas × 12 lenses,
batched ten at a time, each reviewer read-only and limited to three evidence-backed
findings. **270 findings**: 21 blocker, 193 major, 56 minor. Clustered below by root
cause; a cluster counts once however many lenses hit it.

## Clusters

| #   | Cluster                                                           | Severity | Rounds | State                                                                               |
| --- | ----------------------------------------------------------------- | -------- | ------ | ----------------------------------------------------------------------------------- |
| 1   | Ledger keys were global and client-chosen                         | P0       | 11     | **fixed** — keys are `agent_{prompt,settle,refund}:<userId>:…`                      |
| 2   | A refund could fire without a debit of its own                    | P0       | 8      | **half fixed** — guarded by `ChargeResult.created`; still a `grant`, not a `revoke` |
| 3   | A replayed settlement is re-priced from the live balance          | P0       | 8      | open — look up `settleKey` first and return the recorded plan                       |
| 4   | Watermark baseline is wrong on fork/reset; read-modify-write race | P0       | 9      | open — seed at fork, rebase at reset, serialize                                     |
| 5   | A charge and a backup can vanish with the isolate                 | P0       | 5      | open — durable pending marker + startup reconcile; `try/finally` around `syncUp`    |
| 6   | The deploy is green with settlement switched off                  | P0       | 11     | **fixed** — secret in both workflows, `settle` in both smoke loops, test secret     |
| 7   | Restore/backup can lose data                                      | P0       | 5      | open — fail on list error, persist restore remainder, paginate R2 delete            |
| 8   | Files route has no owner check, quota, or restore                 | P1       | 6      | open                                                                                |
| 9   | SSE idle streams never rotate; a deploy detaches viewers          | P1       | 5      | open                                                                                |
| 10  | Client submit/cache/reducer edges                                 | P1       | 10     | open                                                                                |
| 11  | The "free" billing contract is implicit                           | P1       | 8      | open — only an explicit `0` means free                                              |
| 12  | Removal/tombstone/purge edges                                     | P1       | 5      | open                                                                                |
| 13  | Port contracts lie (result shapes, missing `implements`)          | P2       | 10     | open                                                                                |
| 14  | Tests do not gate the money path                                  | P2       | 16     | open — add payment/credits suites to CI                                             |
| 15  | Docs contradict the shipped key/state                             | P2       | 12     | partly (keys changed again after the doc pass)                                      |
| 16  | Exec invents success/cancel semantics                             | P2       | 3      | open                                                                                |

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
