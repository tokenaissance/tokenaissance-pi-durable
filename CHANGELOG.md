# Changelog

All notable changes to this deployment. Dates are the date of the deploy that
carried the change.

## [Unreleased]

### Added

- **The `exec` tool ships**: model-written JavaScript runs in a Dynamic Worker per conversation with no bindings, and reaches the internet only through `/api/agent/egress`, which refuses private/loopback hosts, re-validates every redirect and caps a response at 1 MiB; it is off by default (`agent_exec_enabled` + `agent_exec_allowlist`), needs `LOADER`, the `EGRESS` service binding and `AGENT_EGRESS_SECRET`, and fails closed when either of the last two is missing.

## [0.2.7] - 2026-10-27

### Changed

- **The landing page lost four template shapes**, chosen from a detector audit rather
  than guessed at: the tracked-caps eyebrow above the headline became the first words of
  the headline; the six 40 px icon tiles became icons beside their headings; the dot
  pattern behind the hero is gone, and the emptiness is now a rule in `DESIGN.md` (the
  Empty First Screen rule, with one exception — a hero may show the product, never a
  drawing of an idea); the orphan word is gone twice over, via `text-wrap: pretty` and a
  shorter sentence.
- **The hero headline is one size down** (4xl/5xl/6xl). Folding nine characters of brand
  into the `h1` made a 52-character sentence render at 72 px and fill 30 % of the
  viewport; `impeccable detect` caught it against the deployed dev site and not against
  localhost, which is the argument for scanning the deployment.
- **`/blog` no longer skips a heading level**: `<h1>Blog</h1>` was followed by `h3` card
  titles, so the outline jumped from one to three. The card takes its level now.

## [0.2.6] - 2026-10-27

### Fixed

- **A conversation's workspace was shared by every user who had one with the same number.**
  pi counts conversations per user (`1`, `2`, …), and the Sandbox Durable Object and the R2
  prefix were named with that number alone — so `sandbox "7"` was every user's seventh
  conversation. Measured on dev: eleven accounts shared one container, and
  `GET /api/agent/sessions/7/files` served whichever of them wrote last; removing one
  conversation deleted another user's backup. The name is now `<userId>:<conversation>`,
  derived from the session rather than the request. Measured after: two accounts, both with
  a conversation `7`, one writes `iso-proof.txt` — the writer sees it, the other sees an
  empty listing.
- **Stopping a run left its command running.** pi's `ExecutionEnv` offers a running command
  a timeout but no cancellation, so `abort` stopped the model and the `bash` kept going
  until its own 30 s. The Sandbox object now tracks what it started and `killAll` signals it;
  `verify:sandbox` asserts a `sleep` is gone after the abort (and fails if `killAll` stops
  killing — checked by mutation).
- **A backup that could not read the workspace recorded it as empty.** `collectWorkspace`
  swallowed a failed directory listing, so "the container is down" and "there is nothing
  here" were the same value; with no prior manifest `syncUp` wrote `{"files":[]}` and
  reported success with no reason. It now reports `collect-failed` and writes nothing.

- **`read` refuses a binary file instead of decoding it.** A PDF or a zip reached the
  model as a screen of `U+FFFD`; the host now sniffs the first 8 KiB (a NUL byte, or
  bytes that cannot be UTF-8) and answers with the file's name and size, pointing at
  `read_image` and the workspace download. Images were already refused by pi itself —
  this closes the file types its image sniff does not cover.

- **The landing page threw away its own tree on load.** `SupportWidget` decided whether
  to render from a query whose cache arrives hydrated, so the first client render saw
  `tickets: true` where the server had rendered `null` — React reported "Hydration failed
  because the server rendered HTML didn't match the client" and re-rendered the page.
  Found by scanning the running page, which is the only place it shows.

### Added

- **An account can be deleted, and deleting it erases.** `DELETE /api/account` asks
  the agent object to erase itself (every conversation's R2 prefix, then its own
  storage — pi's tables included) and then deletes the database rows that name the
  user. Until now the documented answer was a manual `delete from user`, which removed
  sign-in and left every transcript behind. There is a "Danger zone" in settings that
  calls it.
- **`abort` writes an audit event.** `agent_run_aborted` existed in the event table with
  labels in both locales and had never been recorded; it now is, with `sessionId` and
  `aborted` (`false` means "asked to stop, nothing was running").
- **A workspace browser.** `GET /api/agent/sessions/:id/files` lists a directory (≤100
  entries, no recursion) and downloads any file; the conversation header opens a read-only
  panel with a breadcrumb, image preview and per-file download.
- **`pnpm bench:cold-start`.** Measures the prompt path (submit → 202, first frame,
  `run_end`) against a deployment; the numbers in `docs/ARCHITECTURE.md` had been taken by
  hand and mixed the probe's `exec` timing with the user's wait.
- **Sandbox failure-path tests.** Timeout vs. transport failure, non-zero exit as a result,
  `dispose` on a dead container, and the R2 sync failures — 16 tests over a fake container.

## [0.2.5] - 2026-10-27

### Removed

- **`/api/agent/sandbox-probe`.** It existed because container behaviour could only be
  checked by hand, and it was reachable by any signed-in user. `pnpm verify:sandbox` now
  asserts the same things against a real container — `exec` and the `HOME` it sees, a cold
  disk after `destroy()`, the R2 round trip, the workspace size — locally and in CI, so the
  route was a diagnostic surface with no remaining purpose. `/api/agent/version` stays: it
  answers whether a Durable Object is running the current build, which no test can answer for
  an object that already exists.

### Fixed

- **A passing container check could still cancel its job.** `wrangler dev` spawns node,
  workerd and esbuild; a SIGTERM to the parent did not reach them, the inherited pipes kept
  the event loop alive, and CI ran a green result until the 25-minute timeout. The child now
  runs in its own process group, the group is signalled, and the script exits explicitly.
  Measured after: 72s in CI, 15s locally.

## [0.2.4] - 2026-10-27

### Added

- **A workspace that is too large says so.** The workspace is measured after every run
  (`du -sb /workspace`, logged as `session.workspace_size`); past **1 GiB** the next prompt is
  refused with `413 {reason: 'workspace_full', bytes}` instead of failing later as a random
  command error. Nothing is deleted on the user's behalf.
- **A drawn image in the answer.** A code span that ends its paragraph and names a workspace
  image ("**File:** `chart.png`") renders a captioned figure linked to the full file. Fenced
  blocks and mid-sentence paths stay code: an example is not a reference, and a picture
  between two words breaks the line.

### Fixed

- **Removing a conversation deletes its R2 backup — now actually.** The call had been lost
  by a later edit and nothing failed, because removing the prefix is not on any happy path.
  Testing it found the gap: a backup of 5 files / 30,291 bytes, `DELETE` → `{removed: true}`,
  container `running: true → false`, and the prefix then answered "The specified key does not
  exist" for both the manifest and a file inside it. Without the fix, a deleted
  conversation's files came back on the next prompt that touched the same id.

### Changed

- **The per-turn price is on hover.** Every turn printed "1,398 tokens · $0.0001" above its
  actions; the number is still there, on the timestamp's tooltip, and the row keeps only the
  time and the two icon buttons.
- **The composer fits a phone.** At 375px the Send label took a third of the row and pushed
  the placeholder onto two clipped lines: the label is desktop-only now (icon + `aria-label`
  on small screens) and the placeholder is "Ask the agent…". Measured at 375×812: composer
  185 → 233px, one-line placeholder, no horizontal scroll.
- **The inline image frame reserves space.** The box is at least 2.5rem and grows with the
  image, so a small file no longer renders as a bare dot and nothing shifts when the bytes
  arrive; a tall image still moves the text once. A fixed 4:3 frame was tried and rejected —
  it made a 24px image look like a broken picture in an empty box.

### Fixed

- **Reads and writes refuse symlinks.** Every component of the path is `lstat`-ed, so a link
  anywhere in it is refused before the file is opened. Measured:
  `alias.png -> swatch.png` → `symlink refused: alias.png`. The shell inside the container
  still follows links; the guard covers the RPC paths, not `bash`.
- **A tiny image no longer renders as a stray dot** (8×8 → at least 24×24, pixelated), and a
  tall preview no longer inflates the line box of the sentence above it (block figure).
- **The inline image cannot break a code block** — the rewrite skips `<pre>`.
- **A restore report no longer counts a failed write** (previous entry), and an empty
  workspace still never overwrites a good backup.

## [0.2.3] - 2026-10-27

### Added

- **The workspace survives a restart.** A container's disk is discarded when it sleeps, so a
  conversation's files used to disappear with no explanation. `Sandbox.syncUp` copies the
  workspace to R2 after each run and `syncDown` copies it back before the next one. Measured
  on dev: write `notes/state.txt`, destroy the container, restore → `files: 1, bytes: 19`,
  then `cat notes/state.txt` → `kept-across-restart`.
  - dependency and cache directories are skipped by design (`node_modules`, `.git`, `.cache`,
    …): they are rebuilt on demand and would dominate every sync;
  - 50 MB per conversation, 10 MB per file, and every skip is reported;
  - an empty workspace never overwrites an existing backup;
  - removing a conversation deletes its backup prefix.

### Fixed

- **`Sandbox.writeFile` creates the parent directory.** `Files.writeFile` refuses a missing
  parent, and only the tool path created one — restoring any file inside a directory failed
  until the shared method did it.
- **A restore report no longer counts a failed write.** It reported `files: 1` and
  `skipped: [same file]` at once, which hid the failure behind a success.

## [0.2.2] - 2026-10-27

### Changed

- **One container per conversation.** `Sandbox` is addressed with
  `idFromName(<conversation id>)` instead of the user, so a workspace belongs to exactly one
  transcript and no other conversation can reach it. Measured cold start, end to end:
  **1,445 ms** (442 ms inside `exec`); warm **15 ms**.
- **The workspace is the container's `/workspace`.** The per-conversation subdirectory, the
  `unshare -m` bind mount that hid its neighbours, and the three-spelling path normalisation
  are gone (36 insertions, 95 deletions) — there is no parent directory left to escape into.
- **Removing a conversation disposes its sandbox** (stop the container, clear the object's
  storage) instead of deleting the workspace first: the disk is ephemeral, so stopping
  discards it, and deleting first could start a stopped container just to delete files.
  Measured: `running: true` before, `running: false` after.

### Added

- **`read_image`.** pi's `read` refuses images, so "show me the image" used to end in `cat`
  and a wall of bytes. The tool returns a pi-ai image block, the model sees the picture
  (measured: it named a colour the tool's text never carried), and the transcript renders
  the returned image above the step's fold, always visible.
- **`GET /api/agent/sessions/:id/files`** — one workspace image for preview (owner only,
  path pinned to the workspace, raster formats only, 5 MB, `no-store`).
- **`GET /api/agent/version`** — `{worker, agent, current}`: the build serving the request
  versus the build the user's `AgentSession` was created under. A Durable Object keeps
  running the script it was created with, and that ambiguity cost three rounds of
  debugging.
- **`scripts/ensure-config.mjs`** — applies the bindings that carry no values
  (`version_metadata`, `browser`, `ai`, `durable_objects`, `migrations`, `containers`) to
  the config the deploy workflows build from a secret, and the dev deploy now copies every
  non-build key from its config.
- **A smoke test after each dev deploy** that fails when a binding is missing or the
  version id is absent — a deploy can succeed while shipping a Worker without `SESSION`.

### Fixed

- **Removing a conversation that is mid-run is refused** ("still running"), instead of
  disposing the sandbox under the running task.
- **Binary output is never printed as prose**: tool results and fenced blocks carry
  `PNG image · 74 bytes` rather than mojibake.
- **The preview endpoint is not cacheable** (`no-store`); a deleted image kept rendering
  from the browser cache for a minute and made two verification runs look like failures.
- **CI pins pnpm to `9.15.0`**; a newer patch rejected the lockfile with
  `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH` on a tree that installs cleanly.

## [0.2.1] - 2026-10-26

### Added

- **Streaming that actually streams.** The reducer ignored `thinking_delta`,
  `thinking_start` and `text_start`, so a thought appeared only when its message
  committed — next to the answer. Reasoning now renders above the answer, open, while
  it grows (measured: 104 → 560 characters over 3.5 s).
- **One reasoning disclosure per turn.** A five-step task produced eight of them; the
  thinking of every assistant message since the user's prompt is now collected into
  one panel labelled with the step count.
- `docs/evidence/` — screenshots and the measurements behind these claims.

### Fixed

- **The transcript follows the stream.** `MessageScrollerProvider` defaults
  `autoScroll` to false, so the view stayed at the top while the answer grew below the
  fold; and a commit could make the content shorter, which the browser "fixes" by
  clamping `scrollTop` — read as the reader scrolling up, it switched follow mode off.
  The view is pinned after each commit unless the reader had scrolled away.
- **A committed answer is no longer re-typed.** The typewriter restarted at two
  characters when the committed text did not begin with the live text (179 → 6).

## [0.2.0] - 2026-10-26

### Added

- **A browser-rendered read: `fetch_url`.** The sandbox's `curl` could not read a page
  whose content only exists after JavaScript runs, so the model kept reporting that
  sites were "blocked". The agent now has a fifth tool that renders the page in a
  remote browser and returns Markdown (title, prose, tables; 20,000-character cap).
  Keyless — the Browser Rendering binding is the credential. It refuses non-http(s)
  URLs and private hosts.

### Changed

- **Billing is metered by tokens.** One credit is reserved when a prompt is accepted;
  the run settles the difference when it ends, at `agent_credits_per_1k_tokens`
  credits per 1,000 tokens, rounded up. A four-paragraph answer no longer costs the
  same as "say DONE".
- Settlement is idempotent (watermark on the conversation's token total) and does not
  depend on anyone watching the stream: a prompt sent through the API, or with the tab
  closed, is still charged.

### Fixed

- A run that could not cover its remainder is charged what the balance holds and
  recorded as an `agent_tokens_shortfall` event; the delivered answer is not revoked.

## [0.1.3] - 2026-10-26

### Changed

- **The conversation page is a reading surface.** It fills the space the shell
  actually gives it, so the composer can no longer cover the last line of a turn;
  the heading is the conversation's title instead of the word "Conversation"; the
  cost closes its turn instead of sitting under the sentence; reasoning is an inline
  disclosure rather than a full-width dashed box.
- **A failed tool call looks failed.** The card carries `destructive` and the
  reason — `write /workspace/hello.txt: Path escapes the session workspace` — where
  a successful call prints `write Successfully wrote to …`. Both were the same
  neutral chip before.

### Added

- Per-turn **timestamp**, **copy**, and **retry** (puts the prompt back in the
  composer). Retry is a prefill, not a resubmit: re-sending would append a duplicate
  user message to the record.

### Fixed

- Every interactive target is at least 44 px on touch, including the scroll-to-end
  button (was 42 px) and the tool cards (were 20 px).
- The composer keeps its Send button out from under the support bubble on a phone.

## [0.1.2] - 2026-10-26

### Added

- **The model's reasoning is visible.** `thinking` blocks (DeepSeek's
  `reasoning_content`, OpenAI's `reasoning`, Anthropic thinking) were being dropped
  by the projection; they now ride on the assistant entry and render folded under
  "Thought process · N words". `AI_REASONING_EFFORT` is forwarded to the provider,
  because a reasoning model emits nothing to show unless an effort is requested.
- **Per-answer cost** under each response (`969 tokens · $0.0001`), matching the
  session list.

### Fixed

- Tool cards appear when the model makes the call, not when the result lands, so a
  long tool shows as running instead of popping in finished.
- Stop stays visible for the whole run; it used to vanish when the 202 came back,
  because `running` was derived from client state instead of the host's run.

## [0.1.1] - 2026-10-26

### Fixed

- **Conversation spend was reported as zero** for any conversation nobody had
  watched: the figure came from a cache filled only while an event stream was
  attached. It is now summed from the assistant entries, which carry pi-ai's
  per-message usage, so `/api/agent/sessions` reports tokens and USD cost for every
  conversation.
- `toTranscriptEntry` drops nothing now: an assistant entry carries its tool calls
  and its usage.

### Added

- `pnpm test:e2e <base-url>` — the end-to-end run used during development
  (sign-up, session, quota, answer, tool round, abort, usage, archive). 10/10
  against the deployment.

## [0.1.0] - 2026-10-26

First version of `tokenaissance-pi-durable`: the template plus a durable agent that
answers in the browser, runs tools in a sandbox, and speaks Workers AI through an
AI Gateway with no stored API token. Deployed at
`https://tokenaissance-pi-durable.sakurainlab.workers.dev`.

### Added

- **Agent runtime.** One `AgentSession` Durable Object per user (`idFromName(userId)`)
  hosting pi-durable; one `Sandbox` object per user running the container. Tools
  come from `CodingTools` over a `ContainerExecutionEnv`, so `write`/`read`/`edit`/
  `bash` run in `/workspace/<conversation>`.
- **Streaming to the browser.** `GET /api/agent/sessions/:id/events` serves SSE
  frames (snapshot, batch, end) over Durable Object RPC, with rotation at 15 minutes
  and a lag guard at 500 frames/second. The client reconnects with jittered backoff,
  at most twice.
- **Transcript projection.** pi's entries become `user` / `assistant` / `tool-result`
  entries; a failed generation keeps its error instead of rendering as an empty
  bubble; a replayed commit does not duplicate.
- **AI Gateway without a token.** `AI_PROVIDER=gateway-binding` routes the official
  `cloudflare-ai-gateway` catalog and adapters over `env.AI.fetch`
  (`workers-binding.ai/ai-gateway/...`), so caching, retries, logging and model
  routing work with no stored credential. `gateway` (token over HTTPS), the REST
  default, and a deterministic `faux` provider remain available.
- **Conversation UI.** Built on shadcn's AI Elements shapes with the project's Base
  UI components: `Message`/`Bubble` turns, `MessageScroller` with scroll-to-end,
  `Trace` + `CodeBlock` for tool calls (shiki-highlighted, copyable), markdown
  responses, a composer that grows and sends on Enter, Stop only while running, and
  a reveal that reads as typing even when the provider commits a message whole.
- **Session list** with real titles, timestamps, message counts, token spend and USD
  cost per conversation; create lands in the new conversation; delete archives.
- **Access layer.** Per-user quotas counted in the Durable Object (submit 2 s,
  create 3 s, events 1 s, abort 0.5 s), plus an IP bucket before auth. Audit events
  for session created / prompt submitted / run aborted / session deleted.
- **Ops.** `GET /api/health` reports binding presence and the active provider;
  agent routes emit `scope=agent` JSON logs; `docs/DEPLOY_AGENT.md` covers deploy,
  smoke tests, triage and the four alerts worth configuring.
- **CI** (`typecheck → tests → format → cf:build`) and a conversation cap of 50 to
  bound growth while deletion waits for the host.

### Changed

- `@earendil-works/pi-ai` 1.1.0 → 1.4.0: its generated gateway catalog gained
  `workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017`, which is now the default
  model on the gateway route.
- Sandbox image bases pinned by digest, so `wrangler dev` stops resolving tags
  against Docker Hub (startup 60–90 s → ~10 s).
- D1 renamed `tokenaissance-db` → `pi-durable-db`; Worker and package renamed
  `tokenaissance-pi-durable` → `tokenaissance-pi-durable`.
- `exec` timeout is 30 s per command; a submission answers `202` because it is
  accepted, not answered.

### Fixed

- Tool calls from OpenAI-shaped providers reached pi with an empty name
  ("Tool is not available"); both tool-call shapes are normalised.
- Streamed text from providers using `choices[].delta.content` produced an empty
  answer with no error; both frame shapes are handled.
- Usage always displayed as 0: the mapper read flat counters off a `{models, tools}`
  structure.
- The gateway URL rewrite rejected every real URL (it compared the wrong path
  segment) and never matched percent-encoded placeholders.
- A quota block landed in `GET /sessions` before the auth check while session
  creation itself was unthrottled.

### Known limitations

- Deleting a conversation archives it; the transcript stays in the object's SQLite
  until pi-durable offers `sessions.delete()` (`docs/UPSTREAM.md`).
- Billing is a fixed number of credits per prompt, off by default; token-based
  settlement is future work.
- The per-IP quota is per isolate; the per-user quota is authoritative.
