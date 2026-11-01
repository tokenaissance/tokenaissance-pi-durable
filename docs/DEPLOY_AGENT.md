# Deploying the agent runtime

A checklist for shipping this project to Cloudflare with the agent pages working.
Everything here was verified locally (`wrangler deploy --dry-run`, `wrangler dev`)
except where it says otherwise.

## Bindings the CI secret cannot keep up with

The deploy workflows receive the whole Wrangler config from a repository secret. A secret
is a snapshot: when a binding is added to the repository, the secret keeps describing the
old shape, and the deployment loses the binding **silently** — `/api/health` then reads
`browser: false` or `version: "unknown"`, which looks like a broken feature rather than a
stale secret. That happened twice (`browser`, `version_metadata`).

So the bindings that carry no values are applied by `scripts/ensure-config.mjs`, which both
workflows run right after writing the config:

| Key                | Binding               |
| ------------------ | --------------------- |
| `version_metadata` | `CF_VERSION_METADATA` |
| `browser`          | `BROWSER`             |
| `worker_loaders`   | `LOADER`              |

The same list also applies `ai`, `r2_buckets`, `services` (`SELF`, `EGRESS`), `durable_objects`,
`migrations` and `containers`. The secret keeps what is genuinely environment-specific:
D1 ids, routes, vars. To add another static binding, add it to `REQUIRED` in that script
rather than to the secret. Test it locally with:

```bash
node scripts/ensure-config.mjs wrangler.jsonc   # prints +key / ~key, or "already present"
```

## Two test suites, and what each can prove

| Suite   | Command             | Runs in                                       | Covers                                                                                                                                                                                                        |
| ------- | ------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pure    | `pnpm test:agent`   | `node --test` + tsx                           | the decisions: path rules, backup filters, manifest rule, the symlink scan, the size boundary, the order of a removal, conversation titles                                                                    |
| Runtime | `pnpm test:workers` | workerd via `@cloudflare/vitest-pool-workers` | the wiring: `SESSION` exists and constructs, R2 returns bytes unchanged, D1 answers, `CF_VERSION_METADATA` reports an id, and `remove()` writes its marker and deletes that conversation's R2 prefix for real |

The runtime suite boots the Worker from `wrangler.test.jsonc`, so a binding that is missing
or misnamed fails a test instead of shipping — which is how two deploys went out without
`durable_objects` and without `ai`.

Two constraints worth knowing:

- **No containers.** The pool runs workerd; `ctx.container` is a `wrangler dev` + Docker
  feature. `exec`, `dispose` against a live container and cold starts remain covered by the
  diagnostic below, by hand.
- **The compatibility date is 2026-08-22**, because the workerd bundled with the pool tops
  out there; production runs 2026-10-26.

## Container checks live in `pnpm verify:sandbox`

`/api/agent/sandbox-probe` was removed. Everything it answered — one `exec` timed inside the
Sandbox object, a cold start after `destroy()`, whether the container is running, the R2
round trip, the workspace size — is now asserted by `pnpm verify:sandbox`, against a real
container, on this machine and in CI (`Verify sandbox`).

It boots `tests/sandbox-worker.ts` through `wrangler dev` with `wrangler.sandbox-test.jsonc`
(Docker builds the image once) and checks, in order: `exec` writes into `/workspace` with
`HOME` set there; `syncUp` copies it to R2; destroying the container leaves a fresh disk;
`syncDown` restores the file and `cat` returns the same bytes; a `sleep` started through the
Sandbox object is gone after `killAll` (the image has no `ps`, so it reads `/proc`); `read`
accepts text in two encodings, an empty file and a file whose 8 KiB boundary splits a
multi-byte character, and refuses png / pdf / zip / elf / gzip as `binary file (N bytes)`;
the workspace size is a
positive number.

The route was a diagnostic that only a signed-in user could reach, and once the container
checks existed it was a product surface with no product purpose. `/api/agent/version` stays:
it answers "is this Durable Object running the current build", which no test can answer for
an object that already exists.

## Removing an account

**In the app**, and this is the path to prefer: settings → Danger zone → delete, which
calls `DELETE /api/account`. It erases rather than hides — the agent object deletes every
conversation's R2 prefix and then clears its own storage (pi's nine tables included), and
the database rows that name the user are deleted with `user` last. It refuses while a
conversation is running, and it succeeds on a retry (the first wipe leaves pi's tables
missing, which `purge` treats as already erased). Measured on dev: `{"erased":true,
"rows":{"deleted":5,"user":true},"conversations":2}`, then D1 `users 0 / sessions 0` and
the old cookie answering `Unauthorized`. See `docs/DATA_RETENTION.md`.

**By hand**, only for the case the app cannot serve — the user cannot sign in, or the
endpoint itself is unreachable. Be clear about what it does and does not do: deleting rows
in D1 removes sign-in and leaves the `AgentSession` object holding every transcript, every
R2 prefix and every credit row. It is a sign-in removal, not an erasure.

```bash
# 1. the rows
npx wrangler d1 execute pi-durable-db --remote --config wrangler.jsonc --command \
  "delete from session where user_id in (select id from user where email='<email>')" # …and the rest
# 2. the backups (one prefix per conversation, keyed workspaces/<userId>:<conversation>/)
#    read them with the REST API, not `wrangler r2 object` — see the next section
# 3. the containers: nothing to do — a per-conversation container is idle and is reclaimed
#    when its Durable Object is evicted; its disk is discarded with it
```

Nothing in this repository can erase an `AgentSession` object without that account's
session; if the erasure is the point, the user has to sign in and use the endpoint.

## `wrangler r2 object` talks to local state, not to the bucket

Recorded 2026-10-27, twice — the first version of this section blamed the colon in the
key and was wrong. `wrangler r2 object get|put|delete` defaults to **local** state
(`.wrangler/state/v3/r2/<bucket>`), so:

```bash
npx wrangler r2 object put "$B/workspaces/<user>:7/manifest.json" --file m.json
# Upload complete.                        ← into .wrangler/state, not into R2
npx wrangler r2 object get "$B/workspaces/<user>:7/manifest.json" --pipe
# ✘ The specified key does not exist.     ← the local store never had it
```

Nothing in that is about the key. `--remote` reaches the real bucket, and it wants an
API token (`CLOUDFLARE_API_TOKEN`) rather than the OAuth session the other wrangler
commands use — which is why this machine can run `wrangler d1 --remote` and still cannot
`wrangler r2 object --remote`.

Read and list through the REST API instead, which works with the OAuth session:

```bash
ACC=<account id>; B=tokenaissance-workspaces
# list — pages at 20, follow result_info.cursor
curl -s -H "Authorization: Bearer $CF_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$ACC/r2/buckets/$B/objects?prefix=workspaces/"
# read one object — the whole key percent-encoded, slashes included
curl -s -H "Authorization: Bearer $CF_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$ACC/r2/buckets/$B/objects/workspaces%2F<userId>%3A7%2Fmanifest.json"
```

The API has no upload, so writing a key needs either `--remote` with a token or a
Worker. That is why the migration below is still outstanding.

The list endpoint pages at twenty and says so (`result_info.is_truncated`), so follow the
cursor — a single call looks like the bucket has exactly twenty objects, and an object a
prefix query finds can look "missing" from the unpaginated view.

The bucket has no object-expiration rule; its only lifecycle rule aborts incomplete
multipart uploads after 7 days, so a backup is never deleted by the platform.

What the bucket held on 2026-10-27, read that way: 21 objects — six prefixes in the
current shape (`workspaces/<uuid>:7/…`), and four legacy ones. `workspaces/53/` holds one
file whose content is `prod-after-removal`; `workspaces/22/` three small files from a dev
account that no longer exists; `workspaces/7/` and `workspaces/228/` empty manifests.
Nothing of a live user's work is stranded.

## Carrying workspace backups over the user-namespaced prefix

Before 0.2.6 the R2 prefix was `workspaces/<conversation>/`, and a conversation id is a
number each user counts on their own — so one prefix held every user's nth conversation.
The prefix is now `workspaces/<userId>:<conversation>/`, and the old keys are **not
readable by the app any more**: nothing looks for them.

`wrangler r2 object` has no `list`, so the keys have to come from the manifests. For each
`(user_id, sessionId)` in `user_event where kind='agent_session_created'`:

```bash
B=tokenaissance-workspaces
# Every one of these needs --remote and CLOUDFLARE_API_TOKEN; without them it edits
# .wrangler/state (see the section above).
# 1. does the old prefix have anything? a backup only exists if a manifest was written
npx wrangler r2 object get "$B/workspaces/7/manifest.json" --remote --pipe
# 2. copy the manifest, then every path it lists, to the namespaced key
npx wrangler r2 object put "$B/workspaces/<user>:7/manifest.json" --remote --file manifest.json
# 3. delete the old key only after the new one reads back
npx wrangler r2 object delete "$B/workspaces/7/manifest.json" --remote
```

Two cases differ:

- **Production was migrated with no ambiguity**, because only one account had ever created a
  conversation — a bare `workspaces/7/` could only be that user's.
- **The old prefix is unattributable in general.** Where more than one user had a
  conversation `7` (dev had eleven), the objects in `workspaces/7/` are a mixture and the
  only correct move is to discard them. Deleting a bare prefix after a namespaced one exists
  is safe; deleting it while it is the only copy loses whatever the last writer put there.

The old Sandbox objects are orphaned by the rename. They are idle with no storage the
Worker reads and are reclaimed on eviction; nothing needs deleting.

## Verifying a deploy that changes Durable Object code

A Durable Object keeps running the code it was created with until it is evicted. A deploy
does not replace an object that is already alive, so an account that has been active for a
while may keep the previous bundle for minutes or hours after `wrangler deploy` returns.

Two consequences, both measured on dev (2026-10-27):

- **Verify with a new account.** A fresh user creates a fresh `AgentSession`, which loads
  the new bundle immediately. Waiting for the old object to go idle works too, but has no
  known deadline and no API: there is no supported way to force an eviction (deleting the
  storage would destroy the transcripts).
- **Half-migrated is a real state.** When the sandbox was addressed per conversation, the
  per-conversation `Sandbox` objects started with the new code while the per-user
  `AgentSession` still ran the old one: `pwd` printed `/workspace` from the new sandbox but
  `read_image` resolved `/workspace/<id>/…` from the old environment. Same user, one
  deploy, two behaviours.

For that reason the dev loop is: deploy, then test with a **new** account, and only then
trust the result.

### Asking instead of guessing

`GET /api/agent/version` (signed in) compares the two:

```json
{ "worker": "9f165207-…", "agent": "9f165207-…", "current": true }
```

`agent` is the version the sign-in user's `AgentSession` object was created under, read
from the `version_metadata` binding (`CF_VERSION_METADATA`); `worker` is the build serving
the request, also exposed as `version` on `GET /api/health`. `current: false` means that
object predates the deploy — wait for it to be evicted or verify with another account,
rather than debugging a change that was never running.

#### Why this stays its own endpoint

It was considered for folding into `GET /api/agent/sessions`, and rejected:

- **An empty list cannot carry it.** Right after a user deletes every conversation — often
  exactly when behaviour looks wrong — there is no row to hang a build id on.
- **One DO-scoped value does not fit a list of sessions.** It would either repeat on every
  row or change `data: Session[]` into `{ items, build }`, which breaks the client contract
  for a field.

It is not folded into `GET /api/health` either: health reports the Worker's build, and the
question here is which script an **already existing** Durable Object is running. No external
API answers that — `wrangler deployments` lists what was deployed, not what an object runs —
so the id has to come from the object itself.

## Environments

Two, and they never share a database:

|               | production                    | dev                               |
| ------------- | ----------------------------- | --------------------------------- |
| Worker        | `tokenaissance-pi-durable`    | `tokenaissance-pi-durable-dev`    |
| URL           | https://new.tokenaissance.com | https://dev-new.tokenaissance.com |
| D1            | `pi-durable-db`               | `pi-durable-db-dev`               |
| `AUTH_SECRET` | production secret             | its own secret                    |
| config        | `wrangler.jsonc`              | `wrangler.dev.jsonc`              |
| deploy        | `pnpm cf:deploy`              | `pnpm cf:deploy:dev`              |

Both configs are gitignored working copies (they carry real ids and URLs);
`wrangler.example.jsonc` and `wrangler.dev.example.jsonc` are the templates.

**A dev deploy is a separate build, not a redeploy.** The client bundle bakes
`VITE_APP_URL` at build time, so `pnpm cf:deploy:dev` builds with the dev URL, points
the generated config at the dev Worker and D1, deploys, and leaves production alone.

**Dev starts empty.** Apply the schema and the first-run settings once:

```bash
npx wrangler d1 migrations apply DB --remote --config wrangler.dev.jsonc
npx wrangler d1 execute pi-durable-db-dev --remote --config wrangler.dev.jsonc --command "
  insert or replace into config (name, value) values
    ('agent_credits_per_prompt','1'),
    ('initial_credits_enabled','true'),
    ('initial_credits_amount','10'),
    ('initial_credits_description','Welcome credits')
"
npx wrangler secret put AUTH_SECRET --config wrangler.dev.jsonc
```

**Test on dev.** Production carries customers' data; a smoke test there creates real
accounts, and its Durable Object keeps the conversations even after the rows are
removed (docs/DATA_RETENTION.md). Only promote a change to production once it works on
dev.

## Continuous deployment

Two workflows, both running the same gates as CI (build → types → agent tests):

| Workflow          | Trigger                               | Ships                          |
| ----------------- | ------------------------------------- | ------------------------------ |
| `deploy-dev.yml`  | every push to `dev`, or manual        | `tokenaissance-pi-durable-dev` |
| `deploy-prod.yml` | manual only, requires typing `deploy` | production                     |

Repository secrets they need:

| Secret                  | What it is                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`  | API token: Workers Scripts **Edit**, D1 **Edit**, Workers Containers **Edit**, Account Settings **Read** |
| `CLOUDFLARE_ACCOUNT_ID` | the account the Worker lives in                                                                          |
| `WRANGLER_DEV_JSONC`    | the whole `wrangler.dev.jsonc` file                                                                      |
| `WRANGLER_JSONC`        | the whole `wrangler.jsonc` file                                                                          |

Create the token at <https://dash.cloudflare.com/profile/api-tokens> (template
"Edit Cloudflare Workers" plus D1 and Containers edit), then:

```bash
gh secret set CLOUDFLARE_API_TOKEN -R <owner>/<repo>
```

The two config files are secrets rather than committed files because they carry the
account's D1 ids and URLs. Update them whenever the deployment changes:

```bash
gh secret set WRANGLER_DEV_JSONC -R <owner>/<repo> < wrangler.dev.jsonc
gh secret set WRANGLER_JSONC     -R <owner>/<repo> < wrangler.jsonc
```

The `production` GitHub environment exists for deployment history, but a plan without
the required-reviewers feature cannot enforce approval — the gate is the `confirm`
input and a human pressing Run.

## 0. Before you start

| Need                             | Why                                                                        |
| -------------------------------- | -------------------------------------------------------------------------- |
| Workers **Paid**                 | Containers and Workers AI are paid features                                |
| A Docker daemon where you deploy | the sandbox image is built at deploy time                                  |
| `pnpm cf:build` succeeds         | it produces `.output/server/wrangler.json`, which is what wrangler deploys |
| `pnpm test:agent` passes         | 7 pure-function tests over the frame/URL/quota logic                       |

## 1. One-time resources

```bash
# D1 — then put the printed id into wrangler.jsonc (database_id)
npx wrangler d1 create pi-durable-db

# AI Gateway — create a gateway named pi-durable in the dashboard, or reuse one.
# Its NAME (not its id) is what CLOUDFLARE_GATEWAY_ID takes.

# Schema (drizzle tables: users, config, orders, …)
npx wrangler d1 migrations apply pi-durable-db --remote
```

The agent's own tables do **not** need a migration: `@earendil-works/pi-durable`
creates its 9 `pi_*` tables inside each Durable Object's SQLite on first use.

## 1b. First-run settings (D1, not env)

Three values live in the `config` table, so a fresh deployment answers 402 on the
first prompt until they are set. Apply once:

```bash
npx wrangler d1 execute pi-durable-db --remote --config wrangler.jsonc --command "
  insert or replace into config (name, value) values
    ('agent_credits_per_prompt','1'),
    ('initial_credits_enabled','true'),
    ('initial_credits_amount','10'),
    ('initial_credits_description','Welcome credits')
"
```

- `agent_credits_per_prompt` — credits charged per prompt. Unset means **1**; `0`
  makes the agent free. This is the only free switch. Any other unparsable value
  (blank, `abc`, negative, fractional) logs `billing.price_invalid` and charges
  the default of **1** — it never falls back to free.
- `initial_credits_enabled` / `_amount` — welcome credits on signup. Without them a
  new customer's first prompt answers **402**, which is correct for a paid product
  only if you _intend_ them to buy before trying.

The values are cached in memory for an hour, so redeploy (or wait) after changing
them.

## 2. Variables and secrets

| Name                                           | Kind   | Value                                                                   | Needed by                   |
| ---------------------------------------------- | ------ | ----------------------------------------------------------------------- | --------------------------- |
| `AUTH_SECRET`                                  | secret | `openssl rand -base64 32`                                               | auth                        |
| `VITE_APP_URL`                                 | var    | the production origin                                                   | auth redirects, asset URLs  |
| `AI_PROVIDER`                                  | var    | `gateway-binding`                                                       | the keyless gateway route   |
| `CLOUDFLARE_GATEWAY_ID`                        | var    | `pi-durable` (the gateway NAME)                                         | `gateway-binding`           |
| `AI_MODEL`                                     | var    | optional; default `workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017` | model choice                |
| `CLOUDFLARE_API_KEY` + `CLOUDFLARE_ACCOUNT_ID` | secret | only for `AI_PROVIDER=gateway`                                          | the HTTPS gateway route     |
| `DATABASE_PROVIDER`                            | var    | `d1`                                                                    | already in `wrangler.jsonc` |

```bash
npx wrangler secret put AUTH_SECRET
# vars live in wrangler.jsonc "vars" (VITE_APP_URL, AI_PROVIDER, CLOUDFLARE_GATEWAY_ID)
```

Without `AI_PROVIDER` the runtime falls back to Workers AI over REST, which needs
the two `CLOUDFLARE_*` values above. Without any of them, generation fails at the
first prompt — the pages still load.

## 2b. Granting credits

Support needs a way to credit an account without touching SQL by hand:

```bash
# the deployed D1
pnpm credits:grant --email=customer@example.com --credits=100 --remote

# the database DATABASE_URL points at
pnpm credits:grant --email=customer@example.com --credits=100

# optional: a description and an expiry
pnpm credits:grant --email=c@example.com --credits=50 --expires-days=30 \
  --description="Goodwill" --remote
```

The row is written the way `grant()` writes it — `transaction_type=grant`,
`transaction_scene=gift`, `status=active`, `remaining_credits` equal to `credits` —
so the FIFO consumption path treats it like any other grant. The script prints the
resulting balance and refuses an unknown email, a non-positive amount, or a bad
expiry.

It writes the database directly, so no `user_event` row is recorded; the credit
history itself appears in the admin timeline because that reads the `credit` table.

## 3. Deploy

```bash
pnpm cf:deploy        # cf:build + wrangler deploy
```

What to expect on the first deploy:

- the sandbox image builds (1–3 minutes) and is uploaded with the Worker;
- the Worker grows to ~12.7 MiB (2.6 MiB gzip) because the agent bundles pi-ai,
  pi-durable and agents;
- `migrations` v1 registers `AgentSession` and `Sandbox` as SQLite-backed Durable
  Objects. Changing that later needs a **new** migration tag, never an edit to v1.

## 3b. Container network access

The sandbox starts with `enableInternet: true` (`src/core/agent-runtime/sandbox.ts`),
because a coding agent that cannot `npm install` or fetch a page is not useful.

Tradeoff, accepted deliberately: whatever the prompt puts in front of the tools can be
sent out. Each user has their own container, no credentials are mounted into it, and
the agent's own API keys live in the Worker, not the sandbox — so the exposure is the
user's workspace.

**A warm container keeps the network setting it started with.** After changing this
flag, containers that were already running stay offline until they recycle: the
inactivity timeout is 10 minutes, or start a new conversation as a different account
to get a fresh container. Symptom of a stale one: `curl` fails with
`Resolving timed out`, `0600`-style codes, or "network is unreachable".

## 3b-2. Token settlement

A prompt reserves one credit; the rest is settled when its run ends, on the tokens the
run actually spent:

```
submit → reserve 1 credit
run ends → AgentSession.settleRun()
           tokens since the last settlement × agent_credits_per_1k_tokens, rounded up
           → POST /api/agent/settle (self binding + AGENT_SETTLE_SECRET)
           → consume the difference
```

Why the callback exists: the Durable Object cannot write the credit tables (modules
own them), so it asks the Worker's own request path to do it. The secret stops a
browser from calling the endpoint and paying nothing.

- **Rate**: `agent_credits_per_1k_tokens` in the config table (default 1). A 1,511-token
  run costs 2 credits; a 1,000-token run costs 1.
- **Idempotent**: the ledger's unique `transaction_no` is keyed by user, session and
  `operationId`, so a retried POST debits once. The watermark — the conversation's total
  token count at the last settlement — is the other guard: a replayed `run_end` finds a
  zero delta.
- **Fork and reset rebase the watermark**: a fork starts with the parent's entries, so its
  watermark is seeded at the tokens it inherited — the first settlement bills only the
  fork's own turns, never the copied history. `reset` truncates the transcript, so it
  rebases the watermark to the new total; without that, the total would sit below the
  watermark and every run until the conversation caught up would be free. A settlement
  that still sees a decreased total charges nothing and rebases instead of going negative.
- **Durable before the answer**: `submit` writes `settle-pending:<operationId>` before the
  settlement is handed to `waitUntil`. If the object is evicted between `run_end` and the
  intent write, startup re-prices that operation from the transcript and leaves the intent
  for the drainer's alarm to post. The marker is deleted as soon as the intent exists, so a
  crash cannot schedule the same range twice.
- **Retries**: a POST that fails with transport, a 5xx, 408 or 429 is retried by the
  object's alarm on a 1 min → 1 h backoff and surrendered after 24 h
  (`agent_settle_surrendered`). Any other refusal is terminal: it is dropped on the first
  attempt and logged as `agent_settle_refused`.
- **No spectator needed**: settlement is driven by `submit()` awaiting the operation,
  not by someone watching the stream — an API client or a closed tab still pays.
- **Shortfall**: a run whose balance cannot cover the remainder is charged what is
  left and recorded as an `agent_tokens_shortfall` event. The answer is not revoked.
- **Required**: an `AGENT_SETTLE_SECRET` secret, and the `SELF` service binding in the
  deploy config. Without either, settlement is skipped (the reservation still applies).

## 3c. Browser Rendering (the `fetch_url` tool)

Declared as a binding, not a token:

```jsonc
"browser": { "binding": "BROWSER" }
```

The agent gets one more tool, `fetch_url`, which renders a JavaScript page in a
remote browser and returns Markdown. `curl` in the sandbox still handles plain HTML
and JSON; this is for pages whose content only exists after the app runs.

- Billing is **browser hours**: 10 hours/month included on Workers Paid, then
  $0.09/hour ([pricing](https://developers.cloudflare.com/browser-run/pricing/)).
  A fetch is a few seconds. The tool caps a page at 20,000 characters.
- A session is closed in a `finally`, so a failed navigation does not leave a
  browser open until its 60-second idle timeout.
- The tool refuses non-http(s) URLs and private hosts (localhost, 10/8, 192.168/16,
  169.254/16, 172.16/12) rather than letting the model probe the network it runs on.
- Local `wrangler dev` cannot reach the binding; the tool reports that plainly
  instead of failing obscurely.

## 3d. The `exec` tool: an isolated worker behind an egress gateway

`exec` runs model-written JavaScript in a Dynamic Worker of its own — one per program
(`tokenaissance-exec-v2:<conversationId>:<code hash>`), a fresh `env` holding only
`CTX.conversationId`, and `cpuMs` capped at 10 s (default 2 s). It is registered next to
`fetch_url` and `subagent` (`src/core/agent-runtime/agent-session.ts`) and is **off by
default**.

**Bindings.** `scripts/ensure-config.mjs` applies `"worker_loaders": [{ "binding":
"LOADER" }]`; `LOADER` is the runtime the code loads into. `SELF` is still needed for
settlement. There is **no `EGRESS` binding and no `AGENT_EGRESS_SECRET`** in the live
path: outbound goes through `ctx.exports.ExecEgressGateway`, a `WorkerEntrypoint`
exported from `exports.cloudflare.ts` (Nitro's `cloudflare_module` preset publishes it).

**How outbound works.** The loader sets

```ts
globalOutbound: this.ctx.exports.ExecEgressGateway({
  props: { conversationId },
});
```

so every `fetch()` (and `connect()`) the loaded worker makes arrives at that gateway with
its **original URL** — there is no JSON envelope, no target parameter and no token. The
loaded worker therefore holds no credential. A service binding to this same Worker is not
a substitute: the response body never reaches the loaded worker while the parent object
awaits its RPC, so the call hangs. The gateway is entered through
`getEntrypoint().fetch(request)`, not a custom RPC method, for the same reason.

**The policy.** `ExecEgressGateway` (`src/core/agent-runtime/egress-gateway.ts`) calls
`assertEgressUrl` (`src/core/agent-runtime/egress.ts`, shared with `fetch_url`): http(s)
only, no credentials in the URL, and loopback/private/link-local hosts refused in IPv4 and
IPv6 (including `127.1`, `2130706433`, `[::ffff:127.0.0.1]`).

> **The check is on the literal host, not on DNS.** A public name that resolves to a private
> address still passes: `metadata.example.com` pointing at `169.254.169.254` is fetched.
> Closing that needs a resolver pin or an egress filter at the platform, not a URL test —
> do not describe this policy as full SSRF protection. A refused URL gets
> `403` with `egress blocked <url>: <reason>` **as a Response**, never a thrown error: an
> exception raised inside the loaded worker does not survive the RPC back to the parent and
> the tool call is recorded as "history ends before this call completed". Redirects are
> followed by hand (`redirect: 'manual'`) with every `Location` re-validated, the body is
> capped at 1 MiB (`x-egress-truncated: true`), and the call is bounded by a 10 s
> `AbortController`.

> **Do not use `AbortSignal.timeout()` in the gateway.** Its timer does not fire while the
> entrypoint is the loaded worker's `globalOutbound`; the fetch then never settles and the
> tool call disappears. Use `AbortController` with `setTimeout`/`clearTimeout` (the
> 0.3.0 smoke found this on a real deployment).

**Gate.** Both must pass, or the tool is not registered at all:

1. `agent_exec_enabled` is truthy (`1`/`true`/`yes`/`on`). Admin → Users → **Code
   Execution**. Default off.
2. The signed-in user is in `agent_exec_allowlist` (comma-separated emails or user ids).
   Empty or unset means **nobody**.

The request path (`/api/agent/sessions/:id/messages`) reads the config and the session,
then passes `exec: boolean` to `AgentSession.submit`, which installs or removes the
registry extension before the run starts (pi snapshots the registry when a run is
admitted). An older Worker during a rolling deploy omits the flag, which reads as off. A
missing `LOADER` also removes the tool.

**Proving it on a deployment.** `/api/health` must report `bindings.egress: true` (the
legacy flag is still what the smoke script gates on), an allowlisted account needs credits,
then:

```bash
SMOKE_EMAIL=… SMOKE_PASSWORD=… pnpm smoke:exec https://dev-new.tokenaissance.com
```

It asserts twelve things end to end: `1+1` → `{"output":2}`; `https://example.com` → 200
**through the gateway**; `http://169.254.169.254/` → `403 egress blocked`; `while(true){}`
killed inside 2× the CPU budget while the session still answers; `/api/health` reports
`bindings.workspace: true`; a subagent reports `details.childId`; and the child's
`sub.txt` reads back through the parent's `/files`, which is the only proof that the
child shares the parent's container. Verified 11/11 on dev at 0.3.0; the workspace
health assertion is the twelfth check.

**Which path `exec` takes (since 0.4.1).** An account with the Computer flag runs
`exec` on the workspace's `WorkerJavaScriptBackend` — same `LOADER`, same
`ctx.exports.ExecEgressGateway` as `globalOutbound`, CPU capped at 10 s, `onInterrupt: 'fail'`.
An account with `agent_exec_enabled` but not the Computer flag keeps the legacy loader path in
`exec-worker.ts`, because it has no workspace to run in. Both answer the same gate and the same
gateway; only the host of the program differs. Phase 3 removes the legacy path once the
container backend stops being experimental and `bash`/`/files` move with it.

## 3e. The conversation workspace: SQLite-backed file tools

`ConversationWorkspace` is a second Durable Object a conversation can own: one per
conversation, named `ws:<userId>:<conversationId>`, holding files in **its own SQLite**
through `@cloudflare/computer@0.8.0`'s `Workspace` (absolute paths under `/workspace`,
no container). It is **off by default** and gated twice.

**Bindings and the `v2` migration.** `wrangler.jsonc`, `wrangler.dev.jsonc` and
`wrangler.test.jsonc` declare `{ "name": "WORKSPACE", "class_name":
"ConversationWorkspace" }`. The migration is a new tag, with `v1` kept:

```jsonc
"migrations": [
  { "tag": "v1", "new_sqlite_classes": ["AgentSession", "Sandbox"] },
  { "tag": "v2", "new_sqlite_classes": ["ConversationWorkspace"] }
]
```

`scripts/ensure-config.mjs` replaces `durable_objects` and `migrations` wholesale, so
both entries must stay in its `REQUIRED` structure; the deploy workflows run it before
`wrangler deploy`. `exports.cloudflare.ts` must export `ConversationWorkspace` (it does,
next to `AgentSession`, `Sandbox` and `ExecEgressGateway`). Never ship a version without
that export while the flag can be enabled: the object checks `Boolean(env.WORKSPACE)` and
a half-wired Worker degrades to the container tools, logging `computer.binding_missing`
once, rather than throwing on the first file call.

**The two admin settings.** Admin → Users → **Agent Workspace** holds the switch
`agent_computer_enabled` (default off; `1`/`true`/`yes`/`on` are on) and the text
`agent_computer_allowlist` (comma-separated emails or user ids). Both must pass: an empty
allowlist is **nobody**, and an unreadable config is **off**. `computerAllowedFor` in
`src/server/agent/computer-gate.ts` makes that decision on the request path; the object
also requires its own `WORKSPACE` binding, persists the effective answer as
`computer-allowed`, and replays it in `onStart` for a resumed run.

**What changes for a flagged conversation.** `workspace-tools.ts` installs the
`createPiTools()` set — `read`, `ls`, `find`, `grep`, `write`, `edit`, `delete` — each
call routed to that conversation's `LazyWorkspaceClient` (a subagent child resolves to
its parent). `edit` is the only **replay-unsafe** tool (read-all/splice/write; a
recovered call must not write twice); the other six are `replay: 'safe'`. The same
install swaps `CodingTools` for a bash-only container extension, so **`bash` still runs
in the container** and only the file tools moved. One client is cached per owner
conversation in `WorkspaceToolbox` — dialled once, disposed on teardown (an evicted
object drops the map with its isolate), never created per call (the RPC layer does not
collect remote stubs on its own).

**The split store, in phase 1.** `bash` sees the container's `/workspace`; the file
tools see the object's SQLite. `workspace-bridge.ts` mirrors `write`/`edit`/`delete`
into the container best-effort, and a workspace `read`/`edit` miss is imported from the
container once, at +1 RPC per mutation and per miss. A failed mirror is logged
(`computer.mirror_failed`) and the workspace result is still returned — a one-path
visibility gap, not a failed write. **`/files` stays container-backed in phase 1**: it
reads the same store `bash` writes, not the SQLite workspace, so a file written only by a
tool is not listed there until the bridge mirrors it. `syncDown` still restores the
container only; the SQLite side has its own import (below).

**Import/export contract.** Both sides use the backup name (the Sandbox name,
`<userId>:<conversationId>`) and the v1 layout:

| Key                               | Meaning                                                     |
| --------------------------------- | ----------------------------------------------------------- |
| `workspaces/<name>/manifest.json` | `{ version: 1, savedAt, files: [{ path, size }] }`          |
| `workspaces/<name>/<path>`        | the body of one entry                                       |
| `restore:<name>`                  | import/restore watermark (`savedAt`, `restored`, `lastKey`) |
| `imported:<name>`                 | import finished; every later call is a no-op                |
| `exported:<name>`                 | when the last export pass ran (the rollback proof)          |

Caps are the backup's: **10 MiB per file** (`MAX_FILE_BYTES`) and **50 MiB per
conversation** (`MAX_TOTAL_BYTES`). An entry over a cap is reported in `skipped`, never
silently dropped; the import checks the bytes that actually arrive, not the manifest's
claim. Separately, the workspace itself is capped at **1 GiB** (`isWorkspaceFull`): a
submit over it answers `413 {reason: 'workspace_full', bytes}`.

After `Sandbox.syncUp` writes the container's manifest, `settleWhenDone` calls
`exportWorkspace` for a flagged conversation. It walks the SQLite workspace and **appends
only paths the manifest does not already name** — a container path always wins, because
`bash` may have the newer copy — rewrites the union manifest last, and records
`exported:<name>` even when nothing was added. It never shrinks a manifest and never
overwrites a container body. `importWorkspace` checks `imported:<name>` first, resumes
from `restore:<name>`, writes entries under `/workspace`, advances the watermark for every
settled entry, and writes `imported:<name>` only at the end. A manifest with no entries
marks the migration done; a missing manifest writes no marker (a backup that appears later
is still importable); a malformed one writes nothing. The first flagged `submit` runs the
import next to `syncDown`, so old R2 work is visible to the file tools; a failure is
logged as `session.workspace_import_failed` and does not fail the prompt.

**Rollback.** The flag is the rollback. Export first, confirm `exported:<id>` is newer
than the last run, then turn `agent_computer_enabled` off: the next prompt is back on the
old tool set and the container's `/workspace`. `npx wrangler rollback <id>` reverts
**code and bindings only** — wrangler prints that it "will not rollback any of the bound
resources (Durable Object, D1, R2, KV, etc)" — and a reverted image does **not** restore
the SQLite workspace. The files come from R2: `syncUp` plus `exportWorkspace` wrote the
union, and the old code's `syncDown` restores it into the container. Disabling is two
steps (export, confirm, flip), never a bare flag flip. Phase 2 keeps the export because
`bash` is still container-side and `syncUp` replaces the manifest with its own set; phase
3 is what moves `/files` and `bash` to the workspace's container backend.

**Teardown.** `remove()` and `purge()` dispose the workspace object first
(`ConversationWorkspace.dispose()` closes the `Workspace` and calls `deleteAll()` on that
object's own storage); `purge()` only then deletes the R2 prefix, disposes the container,
and wipes the session object with `deleteAll()`. A failed dispose aborts the purge while
the ids still exist to retry; the tombstone/purge-intent path is in
`docs/DATA_RETENTION.md`.

**Proving it on a deployment.** `/api/health` must report `bindings.workspace: true`, the
account must be allowlisted and have credits, then:

```bash
E2E_EMAIL=… E2E_PASSWORD=… python3 scripts/e2e.py https://dev-new.tokenaissance.com
```

The Computer step signs in as that account, asks for the `ls` tool and asserts it appears
in the assistant entry's `toolCalls` (`ls`/`delete` do not exist without the workspace).
Without `E2E_EMAIL`/`E2E_PASSWORD` the script prints `SKIP (computer flag off)` and the
default run stays at 15/15 — the throwaway account it creates can never be allowlisted.
`pnpm test:workers` covers CRUD, isolation, subagent→parent, import/export and destroy;
`pnpm test:agent` covers the replay map and per-call routing.

`pnpm smoke:exec` asserts `bindings.workspace` as its twelfth check (next to the
`egress` one), so a deploy that drops the binding fails there instead of silently
degrading the Computer flag to the container tools. The config itself is refused
before wrangler runs: `deploy.mjs` validates the target's three bindings and both
migrations, and `node scripts/deploy.mjs --check` runs that check alone.

## 4. First boot of the container

The container starts lazily, and the first **prompt** is what reaches it: `submit()` restores the
workspace (and measures it) before accepting the prompt, which is where a dormant container is
started. That restoration swallows its own failures, so the start can instead overlap the first
model generation and the first `write`/`bash` pays the remainder — either way the first turn is the
slow one (cold start, ~10–30 s on a cold image). `node scripts/bench-cold-start.mjs` measures it;
docs/ARCHITECTURE.md §2.1 has the recorded spans. The Sandbox object also sets a 10-minute
inactivity timeout.

```bash
npx wrangler tail            # watch for sandbox errors during that first tool call
```

If the tool call fails with a `sandbox-shim` error, the image built from the wrong
donor: `sandbox/Dockerfile` copies `sandbox-shim` from `cloudflare/sandbox` pinned
by digest, and that digest must match the installed `@cloudflare/sandbox` version.

## 5. Smoke test (against the deployed origin)

```bash
BASE=https://<your-worker>.<subdomain>.workers.dev
JAR=/tmp/cj.txt

# 1. sign in (email + password account)
curl -s -c $JAR -X POST "$BASE/api/auth/sign-in/email" \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"…"}'

# 2. create a session  → 200 {data:{id}}
SID=$(curl -s -b $JAR -X POST "$BASE/api/agent/sessions" \
  -H 'content-type: application/json' -d '{}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["id"])')

# 3. submit  → 202 {accepted:true}
curl -s -b $JAR -X POST "$BASE/api/agent/sessions/$SID/messages" \
  -H 'content-type: application/json' \
  -d '{"text":"Reply with exactly: ok","operationId":"smoke-1"}' -w '%{http_code}\n'

# 4. immediate second submit  → 429 (quota: 2s per submission)
curl -s -b $JAR -X POST "$BASE/api/agent/sessions/$SID/messages" \
  -H 'content-type: application/json' \
  -d '{"text":"again","operationId":"smoke-2"}' -w '%{http_code}\n'

# 5. transcript  → assistant text present
curl -s -b $JAR "$BASE/api/agent/sessions/$SID/messages" | python3 -m json.tool | head -30

# 6. event stream  → first frame is a snapshot with entries/usage
curl -sN -b $JAR --max-time 5 "$BASE/api/agent/sessions/$SID/events" | head -4

# 7. tool round  → tool-result entry, and (if the model chooses it) a container start
#    ask for something like: use the write tool to create smoke.txt containing hi
```

A successful run ends with an `assistant` entry whose text is the model's answer,
and `GET /api/agent/sessions` shows `usage.totalTokens` plus a `costUsd` for that
conversation.

## 6. Triage

| Symptom                                                    | Cause                                                   | Fix                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `no such table: config`                                    | drizzle migrations not applied remotely                 | `wrangler d1 migrations apply … --remote`                                                 |
| assistant says `Connection error.`                         | `gateway-binding` could not reach the gateway           | check `CLOUDFLARE_GATEWAY_ID`, and that the `ai` binding is in the deployed config        |
| `AI_PROVIDER=gateway-binding needs the Workers AI binding` | `ai` block missing                                      | add `{"ai":{"binding":"AI"}}`, redeploy                                                   |
| `401 Unauthorized` on every route                          | `AUTH_SECRET` differs from the one users signed in with | rotate and sign in again                                                                  |
| `Invalid base URL`                                         | `VITE_APP_URL` unset                                    | set it in `vars`                                                                          |
| tool errors with `Tool  is not available`                  | the model returned a tool call with no name             | check the provider's tool-call shape (both shapes are handled since the 1.4.0 upgrade)    |
| container never becomes ready                              | image/shim mismatch or Docker build skipped             | rebuild and confirm the `sandbox-shim` copy step ran                                      |
| `429 too_many_requests` while testing quickly              | the quota                                               | wait `retry-after`; intervals are 2 s (submit), 3 s (create), 1 s (events), 0.5 s (abort) |

## 7. Cost and rollback

- **Token spend** is per conversation: `GET /api/agent/sessions` returns
  `usage: {inputTokens, outputTokens, totalTokens, costUsd}`. It is a cache filled
  while a conversation streams; a conversation that has not streamed since the
  object restarted reports nothing rather than zero.
- **Quotas** are per-isolate in memory, not global. They bound a single attacker,
  not a fleet; a strict global budget needs a Durable Object counter.
- **Rollback**: `npx wrangler deployments list`, then `npx wrangler rollback <id>`.
  The container image rolls back with the Worker version.

## 8. The one thing local testing cannot prove

`AI_PROVIDER=gateway-binding` is verified in `wrangler dev` (remote bindings) but
**not** on edge: it depends on `env.AI.fetch` serving
`https://workers-binding.ai/ai-gateway/gateways/{gateway}/…`. If the first prompt
on a real deployment returns `Connection error.`, switch to
`AI_PROVIDER=gateway` with `CLOUDFLARE_API_KEY` + `CLOUDFLARE_ACCOUNT_ID` — same
provider, same catalog, same adapters, HTTPS transport instead of the binding.

## 8b. Deleting a conversation is an archive, not an erase

The host offers no delete (`PiSessions`: get / create / fork / list), so the UI's
delete marks the conversation archived: it leaves the list and cannot be resumed,
while **its transcript stays in the Durable Object's SQLite**. The confirm dialog
says so, and `docs/UPSTREAM.md` records the ask that would replace this with a real
delete.

Removal is three states, not a boolean: `live → deleting → gone`. `remove()` writes the
tombstone (`deleted:<id>`) and a `purge-pending:<id>` intent in one storage write, retries
that intent on the object's next start, and clears it only when the R2 delete and the
container dispose both succeeded. Reads (`messages`, `pending`, `events`) refuse a
tombstone, and a submit answers **410** with `reason: "archived"`. Step order and what
stays behind are in `docs/DATA_RETENTION.md`.

Do not describe this as "deleting the user's data" in product copy until that
upstream API exists (or a schema-versioned cascade is written and tested).

## 8c. Monitoring and alerts

**Health check.** `GET /api/health` answers 200 while the Worker runs and reports
which bindings it can see (no values, no secrets):

```json
{
  "ok": true,
  "bindings": {
    "database": true,
    "sessions": true,
    "sandbox": true,
    "ai": true
  },
  "agent": { "provider": "gateway-binding", "gateway": true }
}
```

Point an uptime monitor at it. A monitor that alerts when the request fails is
better than one that alerts on a body field, because a deploy that breaks the
router fails the request too.

**Logs.** `observability` is on in `wrangler.jsonc`. Agent routes emit one JSON line
per outcome under `scope = "agent"` (`src/server/agent/telemetry.ts`):

```
wrangler tail --format json | jq 'select(.logs[].message | contains("scope"))'
```

Failures log at error level with `event = "<action>.failed"` and an id, never the
message text or tool arguments.

**Alerts to configure in the dashboard** (Cloudflare cannot be configured from this
repo): Workers → Notifications, then

| Signal                                          | Threshold      | Why                                                |
| ----------------------------------------------- | -------------- | -------------------------------------------------- |
| Exceptions                                      | > 0 in 5 min   | a thrown error in a route or the object            |
| 5xx rate on `/api/agent/*`                      | > 1% in 10 min | provider or storage trouble                        |
| p99 latency on `/api/agent/sessions/*/messages` | > 5 s          | generation is not the problem; the request path is |
| Worker CPU p99                                  | > 20 s         | a runaway turn (the exec timeout is 30 s)          |

The agent's own cost is visible without alerts: `GET /api/agent/sessions` reports
`usage.totalTokens` and `usage.costUsd` per conversation.

## 9. Deploying a change to the Durable Object class

A deploy replaces the Worker code, but a Durable Object that is already warm keeps
the class it loaded. Adding a method therefore does not exist for those objects
until they are recycled.

Observed while adding `claimQuota`: the new route called it, the warm object
answered `The RPC receiver does not implement the method "claimQuota"`. The runtime
treats that specific error as a rollout window and falls back to the in-isolate
limiter, so users on a warm object get a weaker quota instead of a 500.

When adding a new object method, either tolerate the old class the same way, or
wait for the objects to recycle before relying on the new behaviour.
