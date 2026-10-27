#!/usr/bin/env node
/**
 * Cold-start benchmark against a deployed instance.
 *
 * The cold-start numbers in docs/ARCHITECTURE.md were taken by hand. This is
 * the command that takes them again, through the path a user takes:
 *
 *   sign up (or sign in) → create a conversation → open the event stream →
 *   submit the smallest prompt that makes the agent run one shell command →
 *   measure the stream.
 *
 * Per sample, from the instant the prompt is submitted:
 *
 *   submitMs     request → 202. The object restores the workspace before it
 *                accepts the prompt, and that is what starts a dormant
 *                container, so on the first prompt this is not a constant.
 *   firstByteMs  request → the first SSE frame (usually the `submission` /
 *                `run_start` batch)
 *   runStartMs   request → `run_start`
 *   toolStartMs  request → the `bash` tool's `tool_execution_start`
 *   toolMs       that tool's start → end, i.e. the container part as the
 *                stream sees it
 *   runEndMs     request → `run_end`
 *
 * The first sample of a *fresh* conversation is cold: nothing has touched its
 * Sandbox object, so its container has never started. The rest are warm, because
 * the container's 10-minute inactivity timeout outlives a run. One run therefore
 * yields one cold sample and `--runs - 1` warm ones; run the script again (a new
 * invocation creates a new conversation) to take another cold sample.
 *
 * Where the cold cost lands is not fixed: `AgentSession.submit()` restores the
 * workspace (and measures it) before it accepts the prompt, which touches the
 * container, but that restoration swallows its own failures, so the start can
 * instead overlap the first model generation. A cold sample can therefore show a
 * slow `submitMs` with a fast `toolMs`, or the other way round. `run_endMs` is
 * the end of the turn, so it contains the whole cold cost wherever it landed.
 *
 * The container has its own ground truth on a deployment that has the
 * diagnostic route: `/api/agent/sandbox-probe?session=<id>` times one `exec`
 * inside the Sandbox object, and `&stop=1` destroys the container first. When
 * that route is present the script also prints `probe-cold` and `probe-warm`;
 * when the deployment predates it, it prints `probe unavailable` and the stream
 * numbers stand on their own.
 *
 * Usage:
 *
 *   node scripts/bench-cold-start.mjs                  # dev, from .env.development
 *   node scripts/bench-cold-start.mjs --runs 5
 *   node scripts/bench-cold-start.mjs --email me@example.com --password ...
 *   node scripts/bench-cold-start.mjs https://host --runs 3
 *
 * Without `--email` it creates a throwaway account named
 * `bench-cold-<random>@example.com` and prints that address so it can be reaped.
 * Every sample spends model tokens and leaves a conversation behind; deleting
 * the account does not remove its Durable Object's data (docs/DATA_RETENTION.md).
 *
 * The target defaults to dev. Production is refused unless `--allow-production`,
 * because creating an account there costs credits and leaves residue: a prod
 * run is a decision, not something a missing flag can do by accident.
 */
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { loadEnvFile, requirePublicUrl } from './lib/env-file.mjs';

/** Cloudflare's bot fight answers a bare Node user agent with 1010. */
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';

/**
 * The smallest prompt that makes the agent run one shell command.
 *
 * It has to be a *tool* call, not just a model call: the point is the container.
 * `bash` is the tool whose execution reaches the Sandbox object, and one command
 * keeps the tool part one container round trip.
 */
const PROMPT =
  'Use the bash tool to run exactly this command: echo cold-start-ok. ' +
  'Do not use any other tool and do not run any other command. ' +
  'Then reply with just: done.';

/** The submit bucket is 2 s per account (src/server/agent/limits.ts). */
const SUBMIT_GAP_MS = 2_500;

function usage() {
  return `Usage: node scripts/bench-cold-start.mjs [url] [options]

  url                    deployment to measure; defaults to VITE_APP_URL in
                         --env-file (default .env.development)
  --env-file <path>      env file holding VITE_APP_URL (default .env.development)
  --runs <n>             samples against one conversation (default 3)
  --email <address>      existing account; requires --password
  --password <secret>    password for --email
  --session <id>         append to an existing conversation instead of creating one
  --timeout <seconds>    per-sample wait for run_end (default 180)
  --no-probe             do not call the sandbox-probe diagnostic route
  --json                 print one JSON document instead of labelled lines
  --allow-production     permit a target whose host matches .env.production
  -h, --help             this text
`;
}

function fail(message) {
  console.error(`bench-cold-start: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {
    baseUrl: null,
    envFile: '.env.development',
    runs: 3,
    email: null,
    password: null,
    session: null,
    timeoutMs: 180_000,
    probe: true,
    json: false,
    allowProduction: false,
  };
  const takesValue = new Set([
    '--env-file',
    '--runs',
    '--email',
    '--password',
    '--session',
    '--timeout',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(usage());
      process.exit(0);
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '--no-probe') {
      opts.probe = false;
      continue;
    }
    if (arg === '--allow-production') {
      opts.allowProduction = true;
      continue;
    }
    if (takesValue.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined) fail(`${arg} needs a value`);
      i += 1;
      switch (arg) {
        case '--env-file':
          opts.envFile = value;
          break;
        case '--runs':
          opts.runs = Number(value);
          break;
        case '--email':
          opts.email = value;
          break;
        case '--password':
          opts.password = value;
          break;
        case '--session':
          opts.session = value;
          break;
        case '--timeout':
          opts.timeoutMs = Number(value) * 1000;
          break;
      }
      continue;
    }
    if (arg.startsWith('-')) fail(`unknown option ${arg}\n\n${usage()}`);
    if (opts.baseUrl) fail(`two URLs given: ${opts.baseUrl} and ${arg}`);
    opts.baseUrl = arg;
  }

  if (!Number.isInteger(opts.runs) || opts.runs < 1)
    fail('--runs must be a positive integer');
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 10_000)
    fail('--timeout must be at least 10 seconds');
  if (opts.email && !opts.password) fail('--email requires --password');
  if (opts.password && !opts.email) fail('--password requires --email');
  return opts;
}

/** The origin to measure, never a default that could quietly be production. */
function resolveTarget(opts) {
  let base = opts.baseUrl;
  if (!base) {
    const file = loadEnvFile(opts.envFile);
    if (!file.VITE_APP_URL) {
      fail(
        `no URL: pass one as an argument, or set VITE_APP_URL in ${opts.envFile}`
      );
    }
    base = requirePublicUrl(file, opts.envFile);
  }
  base = base.replace(/\/+$/, '');
  const target = new URL(base);
  if (target.protocol !== 'https:')
    fail(`the target must be https, got ${base}`);

  // A bare invocation is dev by default; production has to be named, and even
  // then it has to be allowed, because a run there spends real credits.
  const prod = loadEnvFile('.env.production').VITE_APP_URL;
  if (prod && !opts.allowProduction) {
    let prodHost = null;
    try {
      prodHost = new URL(prod).host;
    } catch {
      prodHost = null;
    }
    if (prodHost && target.host === prodHost) {
      fail(
        `refusing to measure production (${prodHost}) without --allow-production: ` +
          'it creates an account and a conversation that cost credits and stay behind'
      );
    }
  }
  return target.origin;
}

class Client {
  #cookies = new Map();

  constructor(base) {
    this.base = base;
  }

  /** One request, carrying the session cookie the way a browser would. */
  async request(path, init = {}) {
    const headers = new Headers(init.headers ?? {});
    headers.set('user-agent', USER_AGENT);
    // better-auth rejects a cookie-authenticated write with no Origin
    // (`MISSING_OR_NULL_ORIGIN`), which a browser always sends.
    headers.set('origin', this.base);
    if (init.body !== undefined)
      headers.set('content-type', 'application/json');
    if (this.#cookies.size) {
      headers.set(
        'cookie',
        [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; ')
      );
    }
    const response = await fetch(`${this.base}${path}`, {
      ...init,
      headers,
      redirect: 'manual',
    });
    const setCookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [];
    for (const header of setCookies) {
      const [pair] = header.split(';');
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      this.#cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    return response;
  }

  /** Request + parse JSON; `at` is when the whole body had arrived. */
  async json(method, path, body) {
    const response = await this.request(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: response.status, text, data, at: performance.now() };
  }
}

/** One parsed SSE frame with the instant it was read off the socket. */
function parseSseBlock(block) {
  let event = 'message';
  const data = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  if (data.length === 0) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(data.join('\n'));
  } catch {
    parsed = null;
  }
  return { event, data: parsed, raw: parsed === null ? data.join('\n') : null };
}

/**
 * Pumps the events stream into an array, timestamping every frame as it is read.
 *
 * The pump runs on its own, so a slow `POST /messages` (the cold container is
 * started during workspace restore) cannot delay the receipt time of the first
 * frame. The measurements are taken from `receivedAt`, never from when the
 * script got around to looking.
 */
class FrameFeed {
  #reader;

  constructor(response) {
    this.frames = [];
    this.closed = null;
    this.stopped = false;
    this.#reader = response.body.getReader();
    this.#pump();
  }

  async #pump() {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await this.#reader.read();
        if (done) break;
        const at = performance.now();
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const frame = parseSseBlock(block);
          if (!frame) continue;
          frame.receivedAt = at;
          this.frames.push(frame);
        }
      }
      this.closed = 'stream ended';
    } catch (error) {
      this.closed = error instanceof Error ? error.message : String(error);
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.#reader.cancel().catch(() => {});
  }
}

/** The host events a frame carries; a `snapshot` or `end` frame carries none. */
function eventsOf(frame) {
  if (frame.event !== 'batch') return [];
  const data = frame.data?.data;
  return Array.isArray(data) ? data : [];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (condition()) return;
    if (Date.now() >= deadline)
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await sleep(10);
  }
}

function round(ms) {
  return typeof ms === 'number' && Number.isFinite(ms)
    ? Math.round(ms * 10) / 10
    : null;
}

function firstLine(text, limit = 80) {
  const line = String(text ?? '')
    .split('\n')
    .find((candidate) => candidate.trim().length > 0);
  return (line ?? '').trim().slice(0, limit);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const base = resolveTarget(opts);

  const stamp = randomBytes(4).toString('hex');
  const client = new Client(base);

  // ── account ────────────────────────────────────────────────────────────────
  let email = opts.email;
  let createdAccount = false;
  if (email) {
    const signIn = await client.json('POST', '/api/auth/sign-in/email', {
      email,
      password: opts.password,
    });
    if (signIn.status !== 200 || !signIn.data?.user) {
      fail(
        `sign-in failed: HTTP ${signIn.status} ${firstLine(signIn.text, 120)}`
      );
    }
  } else {
    email = `bench-cold-${stamp}@example.com`;
    const password = `bench-${randomBytes(12).toString('hex')}`;
    const signUp = await client.json('POST', '/api/auth/sign-up/email', {
      name: 'Cold bench',
      email,
      password,
    });
    if (signUp.status !== 200 || !signUp.data?.user) {
      fail(
        `sign-up failed: HTTP ${signUp.status} ${firstLine(signUp.text, 120)}`
      );
    }
    createdAccount = true;
  }

  // ── conversation ───────────────────────────────────────────────────────────
  let sessionId = opts.session;
  const createdSession = !sessionId;
  if (createdSession) {
    const created = await client.json('POST', '/api/agent/sessions', {});
    sessionId = created.data?.data?.id;
    if (created.status !== 200 || !sessionId) {
      fail(
        `creating a conversation failed: HTTP ${created.status} ${firstLine(created.text, 120)}`
      );
    }
  }

  // Identity first, results later: a run that dies mid-sample still names the
  // account it created and the conversation it used, which is what has to be
  // cleaned up.
  if (!opts.json) {
    console.log(`# base     ${base}`);
    console.log(`# account  ${email}${createdAccount ? ' (created)' : ''}`);
    console.log(
      `# session  ${sessionId}${createdSession ? ' (created)' : ' (reused)'}`
    );
    if (!createdSession) {
      console.log(
        '# reused conversation: sample 1 is labelled cold, but its container may already have been running'
      );
    }
    console.log(
      `# runs     ${opts.runs} (1 cold, ${Math.max(0, opts.runs - 1)} warm)`
    );
  }

  // ── event stream ───────────────────────────────────────────────────────────
  const stream = await client.request(
    `/api/agent/sessions/${sessionId}/events`,
    {
      headers: { accept: 'text/event-stream' },
    }
  );
  if (stream.status !== 200 || !stream.body) {
    const text = await stream.text().catch(() => '');
    fail(
      `opening the event stream failed: HTTP ${stream.status} ${firstLine(text, 120)}`
    );
  }
  const feed = new FrameFeed(stream);
  try {
    await waitUntil(
      () => feed.frames.length > 0,
      30_000,
      'the stream snapshot'
    );
    if (feed.frames[0].event !== 'snapshot') {
      fail(
        `the stream opened with "${feed.frames[0].event}", expected snapshot`
      );
    }
  } catch (error) {
    feed.stop();
    fail(error instanceof Error ? error.message : String(error));
  }

  // ── samples ────────────────────────────────────────────────────────────────
  const samples = [];
  let lastSubmitAt = -Infinity;
  let failed = false;

  for (let index = 0; index < opts.runs; index += 1) {
    const wait = lastSubmitAt + SUBMIT_GAP_MS - performance.now();
    if (wait > 0) await sleep(wait);

    const mark = feed.frames.length;
    const t0 = performance.now();
    lastSubmitAt = t0;
    const operationId = `bench-${stamp}-${index + 1}`;
    const sample = {
      sample: index + 1,
      // A fresh conversation's first run is the only one that starts the
      // container from nothing; a reused one may still be warm.
      phase: index === 0 ? 'cold' : 'warm',
    };

    let post;
    for (let attempt = 1; ; attempt += 1) {
      post = await client.json(
        'POST',
        `/api/agent/sessions/${sessionId}/messages`,
        {
          text: PROMPT,
          operationId,
        }
      );
      // The quota is per account and the previous sample is a few seconds old;
      // a 429 here means another client used the account, so back off once.
      if (post.status !== 429 || attempt >= 3) break;
      await sleep(2_500);
    }
    sample.submitMs = round(post.at - t0);
    if (post.status !== 202) {
      sample.ok = false;
      sample.error = `submit answered HTTP ${post.status}: ${firstLine(post.text, 120)}`;
      samples.push(sample);
      failed = true;
      break;
    }

    try {
      await waitUntil(
        () =>
          feed.frames
            .slice(mark)
            .some((frame) =>
              eventsOf(frame).some((event) => event.type === 'run_end')
            ),
        opts.timeoutMs,
        'run_end'
      );
    } catch (error) {
      sample.ok = false;
      sample.error = error instanceof Error ? error.message : String(error);
      samples.push(sample);
      failed = true;
      // A run that will not end blocks the next submit; withdraw it so the
      // conversation is not left busy, then stop: a timeout is not a sample.
      await client.json('POST', `/api/agent/sessions/${sessionId}/abort`, {});
      break;
    }

    const frames = feed.frames.slice(mark);
    // A frame that was already being read when t0 was taken is not this
    // sample's first byte; the gap between samples makes that unlikely, but a
    // negative number would be worse than the guard.
    const firstFrame = frames.find((frame) => frame.receivedAt >= t0);
    sample.firstByteMs = round(firstFrame.receivedAt - t0);
    sample.firstFrame = firstFrame.event;

    const tools = [];
    const open = new Map();
    let runStartAt = null;
    let runEndAt = null;
    for (const frame of frames) {
      for (const event of eventsOf(frame)) {
        const payload = event.payload ?? {};
        if (event.type === 'run_start' && runStartAt === null)
          runStartAt = frame.receivedAt;
        if (event.type === 'run_end' && runEndAt === null)
          runEndAt = frame.receivedAt;
        if (event.type === 'tool_execution_start') {
          open.set(payload.toolCallId, {
            name: String(payload.toolName ?? 'unknown'),
            startAt: frame.receivedAt,
          });
        }
        if (
          event.type === 'tool_execution_end' &&
          open.has(payload.toolCallId)
        ) {
          const started = open.get(payload.toolCallId);
          open.delete(payload.toolCallId);
          tools.push({
            toolCallId: payload.toolCallId,
            name: started.name,
            startMs: round(started.startAt - t0),
            ms: round(frame.receivedAt - started.startAt),
          });
        }
      }
    }
    sample.runStartMs = round(runStartAt === null ? null : runStartAt - t0);
    sample.runEndMs = round(runEndAt - t0);
    const bash = tools.find((tool) => tool.name === 'bash');
    sample.toolStartMs = bash ? bash.startMs : null;
    sample.toolMs = bash ? bash.ms : null;

    // Pair the stream's tool calls with the transcript's outputs: an end event
    // alone cannot say whether the command succeeded.
    const transcript = await client.json(
      'GET',
      `/api/agent/sessions/${sessionId}/messages`
    );
    const entries = Array.isArray(transcript.data?.data)
      ? transcript.data.data
      : [];
    const lastUser = entries.map((entry) => entry.kind).lastIndexOf('user');
    const tail = lastUser === -1 ? entries : entries.slice(lastUser);
    const results = new Map(
      tail
        .filter((entry) => entry.kind === 'tool-result')
        .map((entry) => [entry.toolCallId, entry.result])
    );
    for (const tool of tools) {
      tool.result = firstLine(results.get(tool.toolCallId) ?? '');
    }
    sample.tools = tools.map(({ name, ms, result }) => ({ name, ms, result }));
    const assistantError = tail.find(
      (entry) => entry.kind === 'assistant' && entry.error
    );
    if (assistantError) sample.error = assistantError.error;
    // A turn that ends without the tool call is not a cold-start sample, and the
    // reason is in what the model answered: keep a line of it.
    if (!bash) {
      const lastAssistant = [...tail]
        .reverse()
        .find((entry) => entry.kind === 'assistant' && entry.text);
      if (lastAssistant) sample.reply = firstLine(lastAssistant.text, 100);
    }

    sample.ok = Boolean(bash) && !sample.error;
    samples.push(sample);
    if (!sample.ok) failed = true;
  }

  // ── container ground truth ─────────────────────────────────────────────────
  // After the samples, so destroying the container for the cold probe cannot
  // change what they measured.
  let probe = { unavailable: 'not requested' };
  if (opts.probe) {
    try {
      probe = await measureProbe(client, sessionId);
    } catch (error) {
      probe = {
        unavailable: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // ── output ─────────────────────────────────────────────────────────────────
  if (opts.json) {
    console.log(
      JSON.stringify({
        base,
        account: email,
        accountCreated: createdAccount,
        session: sessionId,
        sessionCreated: createdSession,
        samples,
        probe,
      })
    );
  } else {
    for (const sample of samples) {
      console.log(`${sample.phase.padEnd(10)}  ${JSON.stringify(sample)}`);
    }
    if (probe.cold) console.log(`probe-cold  ${JSON.stringify(probe.cold)}`);
    if (probe.warm) console.log(`probe-warm  ${JSON.stringify(probe.warm)}`);
    if (probe.warmUnavailable)
      console.log(
        `probe-warm  ${JSON.stringify({ unavailable: probe.warmUnavailable })}`
      );
    if (probe.unavailable)
      console.log(
        `probe  ${JSON.stringify({ unavailable: probe.unavailable })}`
      );
    console.log(`raw   ${JSON.stringify(samples)}`);
  }

  feed.stop();
  process.exitCode = failed ? 1 : 0;
}

/**
 * The sandbox diagnostic's own numbers, when the deployment has the route.
 *
 * `stop=1` destroys the container and then times one `exec`, so `ms` is the
 * container's cold start as the Sandbox object sees it; the following call is
 * the warm one. `endToEndMs` adds Worker → object RPC. Absent on a deployment
 * older than the route (dev may lag dev), which is reported, not fatal.
 */
async function measureProbe(client, sessionId) {
  const path = (query) =>
    `/api/agent/sandbox-probe?session=${encodeURIComponent(sessionId)}${query}`;
  const cold = await client.json('GET', path('&stop=1'));
  const coldData = probeData(cold);
  if (!coldData) return { unavailable: probeReason(cold) };
  // `stop=1` left the container running again, so this second call is warm.
  const warm = await client.json('GET', path(''));
  const warmData = probeData(warm);
  return {
    cold: probeFields(coldData),
    ...(warmData
      ? { warm: probeFields(warmData) }
      : { warmUnavailable: probeReason(warm) }),
  };
}

function probeData(response) {
  return response.status === 200 && response.data?.code === 0
    ? response.data.data
    : null;
}

/** Why the diagnostic route could not answer: an old build, or a refusal. */
function probeReason(response) {
  const detail =
    response.status === 200
      ? (response.data?.message ?? firstLine(response.text, 80))
      : firstLine(response.text, 80);
  return `HTTP ${response.status} ${detail}`;
}

function probeFields(data) {
  return {
    ms: round(data.ms),
    endToEndMs: round(data.endToEndMs),
    runningAtStart: data.runningAtStart,
    runningAfter: data.runningAfter,
    ok: data.ok,
  };
}

await main();
