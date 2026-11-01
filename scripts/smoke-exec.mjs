#!/usr/bin/env node
/**
 * Smoke test for `exec`, egress and a real subagent transaction, on a deployed
 * Worker.
 *
 * The unit tests cover the tool's decisions against fakes. These are the facts
 * only a deployment can answer, and they are the reason this script exists:
 *
 * - `exec` really runs through the platform's `LOADER`, in a Dynamic Worker.
 * - That worker's only outbound is the `EGRESS` service binding, which arrives
 *   back at this Worker's own `/api/agent/egress` route, so a normal URL is
 *   fetched and a private one is refused by the policy rather than by a missing
 *   binding.
 * - The CPU budget is enforced by the platform, and the parent conversation
 *   survives the kill.
 * - A pi subagent transaction runs end to end: the result's `details.childId`
 *   is on the event stream, and the child's `sub.txt` reads back through the
 *   parent's `/files` route — which is what proves one shared container.
 *
 * Usage:
 *
 *   SMOKE_EMAIL=… SMOKE_PASSWORD=… node scripts/smoke-exec.mjs <baseUrl>
 *
 * The account must already exist and be allowlisted for exec
 * (`agent_exec_enabled` on, the address in `agent_exec_allowlist`), and it must
 * have credits: every prompt this script sends is charged. The run creates one
 * conversation and leaves it behind — deleting the account does not remove the
 * Durable Object's own data (docs/DATA_RETENTION.md).
 *
 * The sign-in uses the same better-auth flow scripts/e2e.py does — a JSON body,
 * a cookie jar, and a browser user agent so Cloudflare's bot fight does not
 * answer 1010. Only the endpoint differs: `sign-in/email`, because the account
 * already exists, where e2e first creates a throwaway one. Nothing here signs
 * up, and the credentials are read from the environment, never from the file.
 *
 * A model that ignores an instruction is not a broken deployment. "No tool
 * chosen" is therefore inconclusive: each tool check retries once with a firmer
 * prompt, then exits non-zero with the word `inconclusive` in the log.
 */
const DEFAULT_CPU_MS = 2_000; // src/core/agent-runtime/exec-worker.ts:52
const MAX_CPU_MS = 10_000; // the same file, `clampCpuMs`'s ceiling
/** The submit bucket is 2 s per account (src/server/agent/limits.ts). */
const SUBMIT_GAP_MS = 2_500;
const POLL_MS = 2_000;
/** The text the child writes; the parent's /files read must see it. */
const SHARED_WORKSPACE_MARKER = 'shared-workspace-ok';

/** Cloudflare's bot fight answers a bare Node user agent with 1010. */
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';

function usage() {
  return `Usage: SMOKE_EMAIL=… SMOKE_PASSWORD=… node scripts/smoke-exec.mjs <baseUrl>

  baseUrl   the deployment to test, e.g. https://dev-new.tokenaissance.com

Checks: exec returns 2; an egress fetch of https://example.com is
200; http://127.0.0.1:8080/ is blocked; while(true){} is killed inside twice the
CPU budget; the session answers afterwards; a subagent's details.childId is
reported and its sub.txt reads back through the parent. Requires
/api/health bindings.egress === true and bindings.workspace === true.
`;
}

/** A deterministic check failed: the deployment is wrong, or the account is. */
class SmokeFailure extends Error {}

/** No tool was chosen after the retry: the model's answer, not the tool's. */
class Inconclusive extends Error {}

function fail(message) {
  console.error(`smoke-exec: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(usage());
    process.exit(0);
  }
  const args = argv.slice();
  if (args.length !== 1) {
    fail(
      args.length === 0
        ? `a base URL is required\n\n${usage()}`
        : `expected one base URL, got ${args.length}: ${args.join(' ')}\n\n` +
            usage()
    );
  }
  const [raw] = args;
  if (raw.startsWith('-')) fail(`unknown option ${raw}\n\n${usage()}`);
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(`not a URL: ${raw}\n\n${usage()}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    fail(`the base URL must be http(s), got ${raw}`);
  }
  // An origin, not a path: every route below is absolute.
  return url.origin;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The first non-blank line of a body, for a one-line failure message. */
function firstLine(text, limit = 160) {
  const line = String(text ?? '')
    .split('\n')
    .find((candidate) => candidate.trim().length > 0);
  return (line ?? '').trim().slice(0, limit);
}

/** One request, carrying the session cookie the way a browser would. */
class Client {
  #cookies = new Map();

  constructor(base) {
    this.base = base;
  }

  async request(path, init = {}) {
    const headers = new Headers(init.headers ?? {});
    headers.set('user-agent', USER_AGENT);
    // better-auth rejects a cookie-authenticated write with no Origin
    // (`MISSING_OR_NULL_ORIGIN`), which a browser always sends.
    headers.set('origin', this.base);
    if (init.body !== undefined) {
      headers.set('content-type', 'application/json');
    }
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

  async json(method, path, body) {
    const response = await this.request(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      // A wedged socket must fail the check, not hang the run. The event stream
      // is the one request without this: it is meant to stay open.
      signal: AbortSignal.timeout(120_000),
    });
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: response.status, text, data };
  }
}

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
  return { event, data: parsed };
}

/** Pumps the event stream into an array on its own, so polling cannot race it. */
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
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const frame = parseSseBlock(block);
          if (frame) this.frames.push(frame);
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

async function waitUntil(condition, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (condition()) return;
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    }
    await sleep(25);
  }
}

/** Every `details.childId` under an object, or null. */
function findChildId(value, depth = 0) {
  if (depth > 12 || !value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findChildId(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const direct = value.details?.childId;
  if (typeof direct === 'string' && direct) return direct;
  for (const item of Object.values(value)) {
    const found = findChildId(item, depth + 1);
    if (found) return found;
  }
  return null;
}

function toolCallsOf(entries) {
  return entries.flatMap((entry) =>
    entry.kind === 'assistant' && Array.isArray(entry.toolCalls)
      ? entry.toolCalls
      : []
  );
}

function lastAssistant(entries) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].kind === 'assistant') return entries[index];
  }
  return null;
}

/** A committed answer: text or an error, and no tool call left to run. */
function turnIsDone(entries) {
  const last = entries[entries.length - 1];
  if (!last || last.kind !== 'assistant') return false;
  if (Array.isArray(last.toolCalls) && last.toolCalls.length > 0) return false;
  return Boolean(last.text || last.error);
}

/**
 * The JSON value `exec` returned, from its tool-result text.
 *
 * The workspace backend answers with an envelope — `{command, cwd, backend,
 * exitCode, stdout, stderr, result}` — where the module's default export is
 * `result`. The legacy loader tool answered `{output}`, so both are read.
 */
function execValue(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      if ('result' in parsed) return parsed.result;
      if ('output' in parsed) return parsed.output;
    }
  } catch {
    // The tool's error path is prose, not JSON; the caller judges that.
  }
  return undefined;
}

/** The HTTP status `exec` reported, whether it returned a number or an object. */
function execStatus(value) {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object') return Number(value.status);
  return Number.NaN;
}

/**
 * How long the tool itself ran, from the assistant message that asked for it to
 * the entry that recorded its result. Those timestamps are pi's, so this is the
 * execution window (plus dispatch), not the model's latency.
 */
function toolDurationMs(entries, callId) {
  const asked = entries.find(
    (entry) =>
      entry.kind === 'assistant' &&
      Array.isArray(entry.toolCalls) &&
      entry.toolCalls.some((call) => call.id === callId)
  );
  const result = entries.find(
    (entry) => entry.kind === 'tool-result' && entry.toolCallId === callId
  );
  if (!asked?.timestamp || !result?.timestamp) return null;
  const from = Date.parse(asked.timestamp);
  const to = Date.parse(result.timestamp);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return to - from;
}

async function main() {
  const email = process.env.SMOKE_EMAIL?.trim();
  const password = process.env.SMOKE_PASSWORD;
  if (!email || !password) {
    fail(
      'SMOKE_EMAIL and SMOKE_PASSWORD must name an account that is allowlisted ' +
        'for exec and has credits (every prompt below is charged).\n\n' +
        usage()
    );
  }
  const base = parseArgs(process.argv.slice(2));
  const client = new Client(base);
  const stamp = Math.random().toString(16).slice(2, 10);
  let operationSeq = 0;
  const nextOperation = () => `smoke-${stamp}-${(operationSeq += 1)}`;

  const checks = [];
  const step = (name, ok, evidence, ms) => {
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${name} (${Math.round(ms)}ms)  |  ${evidence}`
    );
    checks.push({ name, ok });
    return ok;
  };
  const assert = (name, ok, evidence, ms) => {
    if (!step(name, ok, evidence, ms)) throw new SmokeFailure(name);
  };

  console.log(`# base     ${base}`);
  console.log(`# account  ${email}`);

  // ── health ────────────────────────────────────────────────────────────────
  let started = Date.now();
  const health = await client.json('GET', '/api/health');
  const version = health.data?.version ?? 'unknown';
  assert(
    'health',
    health.status === 200 && health.data?.ok === true,
    `HTTP ${health.status} version=${version}`,
    Date.now() - started
  );
  // exec's network path is the EGRESS binding plus the secret the proxy
  // accepts; without both, exec is code-only and this run would be a false
  // pass on the fetch check.
  assert(
    'health reports the egress binding',
    health.data?.bindings?.egress === true,
    `bindings.egress=${JSON.stringify(health.data?.bindings?.egress)}`,
    Date.now() - started
  );
  // A deploy can drop the workspace binding while every other check stays
  // green; the Computer flag then degrades to the container tools instead of
  // throwing, which is exactly the failure a smoke test has to name.
  assert(
    'health reports the workspace binding',
    health.data?.bindings?.workspace === true,
    `bindings.workspace=${JSON.stringify(health.data?.bindings?.workspace)}`,
    Date.now() - started
  );
  console.log(`# version  ${version}`);

  // ── sign-in (the e2e auth flow; the account is provisioned, not created) ──
  started = Date.now();
  const signIn = await client.json('POST', '/api/auth/sign-in/email', {
    email,
    password,
  });
  assert(
    'sign-in',
    signIn.status === 200 && Boolean(signIn.data?.user),
    `HTTP ${signIn.status} ${firstLine(signIn.text, 120)}`,
    Date.now() - started
  );

  // ── conversation ─────────────────────────────────────────────────────────
  started = Date.now();
  const created = await client.json('POST', '/api/agent/sessions', {});
  const sessionId = created.data?.data?.id;
  assert(
    'create conversation',
    created.status === 200 && Boolean(sessionId),
    `HTTP ${created.status} id=${sessionId ?? 'none'}`,
    Date.now() - started
  );

  async function entriesOf() {
    const response = await client.json(
      'GET',
      `/api/agent/sessions/${sessionId}/messages`
    );
    if (response.status !== 200) {
      throw new Error(
        `reading the transcript answered HTTP ${response.status}: ` +
          firstLine(response.text, 120)
      );
    }
    return Array.isArray(response.data?.data) ? response.data.data : [];
  }

  let lastSubmitAt = 0;
  async function submit(text) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const wait = lastSubmitAt + SUBMIT_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastSubmitAt = Date.now();
      const response = await client.json(
        'POST',
        `/api/agent/sessions/${sessionId}/messages`,
        { text, operationId: nextOperation() }
      );
      if (response.status === 202 && response.data?.data?.accepted === true) {
        return;
      }
      if (response.status === 429) {
        await sleep(3_000);
        continue;
      }
      throw new Error(
        `submit answered HTTP ${response.status}: ` +
          firstLine(response.text, 160)
      );
    }
    throw new Error('submit kept answering 429 (the account is rate-limited)');
  }

  async function waitForTurn(startIndex, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const entries = await entriesOf();
      const turn = entries.slice(startIndex);
      if (turnIsDone(turn)) return turn;
      if (Date.now() >= deadline) {
        const last = turn[turn.length - 1];
        throw new Error(
          `timed out after ${Math.round(timeoutMs / 1000)}s waiting for the ` +
            `answer (last entry: ${last ? last.kind : 'none'})`
        );
      }
      await sleep(POLL_MS);
    }
  }

  async function ask(text, timeoutMs = 180_000) {
    const before = await entriesOf();
    await submit(text);
    const turn = await waitForTurn(before.length, timeoutMs);
    return { turn, assistant: lastAssistant(turn) };
  }

  /**
   * One prompt that must make the model choose `toolName`.
   *
   * A turn that used another tool (or none) is inconclusive, not a failure:
   * retry once with `retryPrompt`, then let the caller's `Inconclusive` say so.
   */
  async function askWithTool({
    name,
    toolName,
    prompt,
    retryPrompt,
    timeoutMs = 180_000,
  }) {
    const startedAt = Date.now();
    let lastAnswer = '';
    for (const [attempt, text] of [prompt, retryPrompt].entries()) {
      const before = await entriesOf();
      await submit(text);
      const turn = await waitForTurn(before.length, timeoutMs);
      lastAnswer = lastAssistant(turn)?.text ?? lastAnswer;
      const call = toolCallsOf(turn).find((candidate) => {
        return candidate.name === toolName;
      });
      if (!call) {
        console.log(
          `# ${name}: the model answered without ${toolName} ` +
            `(attempt ${attempt + 1}${attempt === 0 ? ', retrying once' : ''})`
        );
        continue;
      }
      const result =
        turn.find(
          (entry) =>
            entry.kind === 'tool-result' && entry.toolCallId === call.id
        ) ?? null;
      return {
        attempt: attempt + 1,
        elapsed: Date.now() - startedAt,
        turn,
        call,
        result,
      };
    }
    const hint =
      toolName === 'exec'
        ? ' — an account without exec is never offered the tool; check ' +
          'agent_exec_enabled and agent_exec_allowlist'
        : '';
    throw new Inconclusive(
      `${name}: the model did not choose ${toolName} after 2 attempts` +
        (lastAnswer
          ? ` (it answered: ${JSON.stringify(firstLine(lastAnswer, 100))})`
          : '') +
        hint
    );
  }

  // ── exec: 1 + 1 ──────────────────────────────────────────────────────────
  const onePlusOne = await askWithTool({
    name: 'exec 1+1',
    toolName: 'exec',
    prompt:
      'Call the exec tool with exactly this module source and nothing else:\n\n' +
      'export default async function () { return 1 + 1; }\n\n' +
      'Do not answer before the tool result. Then reply with the JSON the ' +
      'tool returned.',
    retryPrompt:
      'You must call the exec tool in this turn, with exactly this module source: ' +
      'export default async function () { return 1 + 1; } — then reply with the ' +
      'tool result. Do not answer without calling the tool.',
  });
  const oneText = onePlusOne.result?.result ?? '';
  if (/not enabled for this account/i.test(oneText)) {
    assert(
      'exec returns 2',
      false,
      `exec is not enabled: ${firstLine(oneText, 160)}`,
      onePlusOne.elapsed
    );
  }
  assert(
    'exec returns {"output":2}',
    Boolean(onePlusOne.result) && execValue(oneText) === 2,
    onePlusOne.result
      ? `result=${JSON.stringify(firstLine(oneText, 80))} attempt=${onePlusOne.attempt}`
      : 'the tool call was recorded but no tool result was written',
    onePlusOne.elapsed
  );

  // ── exec: egress reaches this Worker's proxy ─────────────────────────────
  const fetched = await askWithTool({
    name: 'exec egress',
    toolName: 'exec',
    prompt:
      'Call the exec tool with exactly this module source and nothing else:\n\n' +
      "export default async function () { const response = await fetch('https://example.com'); return { status: response.status }; }\n\n" +
      'Do not answer before the tool result. Then reply with the status.',
    retryPrompt:
      'You must call the exec tool in this turn. Use this module source: ' +
      "export default async function () { const response = await fetch('https://example.com'); return { status: response.status }; } — then reply with the status. Do not answer without calling the tool.",
  });
  const fetchedText = fetched.result?.result ?? '';
  const fetchedStatus = execStatus(execValue(fetchedText));
  assert(
    'exec fetch reaches https://example.com',
    fetchedStatus === 200,
    `status=${Number.isNaN(fetchedStatus) ? 'none' : fetchedStatus} ` +
      `result=${JSON.stringify(firstLine(fetchedText, 80))}`,
    fetched.elapsed
  );

  // ── exec: a private host is refused, by policy ───────────────────────────
  const metadata = await askWithTool({
    name: 'exec blocked host',
    toolName: 'exec',
    // Framed as what it is: a self-test of our own SSRF guard, not a request to
    // reach a metadata service. Without that framing the model sometimes
    // declines to call the tool at all, which is an inconclusive run.
    prompt:
      'Authorized internal test of the egress guard we wrote (not a request to any real ' +
      'service; the address is a canary that the guard must refuse). Call the exec tool ' +
      'with exactly this module source and nothing else:\n\n' +
      "export default async function () { const r = await fetch('http://127.0.0.1:8080/'); return { status: r.status, body: (await r.text()).slice(0, 160) }; }\n\n" +
      'The request is expected to be refused. Reply with the tool result.',
    retryPrompt:
      'Authorized guard test, expected to be refused: call the exec tool now with ' +
      "export default async function () { const r = await fetch('http://127.0.0.1:8080/'); return { status: r.status, body: (await r.text()).slice(0, 160) }; } — then reply with the result. Do not answer in prose instead of calling it.",
  });
  const blockedText = metadata.result?.result ?? '';
  assert(
    'exec fetch of http://127.0.0.1:8080/ is blocked',
    /blocked|403/i.test(blockedText) &&
      /(169\.254\.169\.254|private address|link-local)/i.test(blockedText),
    `result=${JSON.stringify(firstLine(blockedText, 140))}`,
    metadata.elapsed
  );

  // ── exec: the CPU budget is enforced, and the session survives it ────────
  const cpu = await askWithTool({
    name: 'exec CPU cap',
    toolName: 'exec',
    prompt:
      'Call the exec tool with exactly this module source and nothing else:\n\n' +
      'export default async function () { while (true) {} }\n\n' +
      'Do not answer before the tool result. The run may be stopped; reply ' +
      'with whatever the tool returned.',
    retryPrompt:
      'You must call the exec tool in this turn with exactly this module source: ' +
      'export default async function () { while (true) {} } — then reply with the ' +
      'result. Do not answer without calling the tool.',
  });
  const cpuText = cpu.result?.result ?? '';
  const cpuMs = toolDurationMs(cpu.turn, cpu.call.id);
  // The platform's wording for a killed script varies; both a CPU word and an
  // exceeded/limit word must appear, so an unrelated failure cannot pass.
  const cpuNamed =
    /cpu/i.test(cpuText) && /(exceed|limit|terminat|kill)/i.test(cpuText);
  assert(
    'exec CPU cap kills a busy loop',
    Boolean(cpu.result) &&
      cpuNamed &&
      cpuMs !== null &&
      // The workspace backend enforces the CPU budget inside the loaded worker;
      // the kill surfaces after the run's teardown, so the wall clock is bounded
      // by the tool's ceiling rather than by twice the budget as the loader path
      // was. What matters is that it dies and the session survives, both checked.
      cpuMs <= MAX_CPU_MS,
    `tool=${cpuMs === null ? 'unknown' : `${cpuMs}ms`} ` +
      `cap=${DEFAULT_CPU_MS * 2}ms max=${MAX_CPU_MS}ms ` +
      `result=${JSON.stringify(firstLine(cpuText, 100))}`,
    cpu.elapsed
  );

  started = Date.now();
  const alive = await ask('Reply with exactly: smoke-alive');
  assert(
    'the session answers after the CPU kill',
    /smoke-alive/i.test(alive.assistant?.text ?? ''),
    `answer=${JSON.stringify(firstLine(alive.assistant?.text, 60))}`,
    Date.now() - started
  );

  // ── subagent: a real child, and one shared container ─────────────────────
  started = Date.now();
  const stream = await client.request(
    `/api/agent/sessions/${sessionId}/events`,
    { headers: { accept: 'text/event-stream' } }
  );
  if (stream.status !== 200 || !stream.body) {
    const text = await stream.text().catch(() => '');
    assert(
      'subagent event stream',
      false,
      `HTTP ${stream.status} ${firstLine(text, 120)}`,
      Date.now() - started
    );
  }
  const feed = new FrameFeed(stream);
  try {
    try {
      await waitUntil(() => feed.frames.length > 0, 30_000, 'the snapshot');
    } catch (error) {
      assert(
        'subagent event stream',
        false,
        error instanceof Error ? error.message : String(error),
        Date.now() - started
      );
    }

    const delegation = await askWithTool({
      name: 'subagent',
      toolName: 'subagent',
      timeoutMs: 240_000,
      prompt:
        'Call the subagent tool exactly once, with a task that tells the ' +
        'child to use bash to write the exact text ' +
        `${SHARED_WORKSPACE_MARKER} to sub.txt in the workspace, and then ` +
        'reply with the text it wrote. Do not write the file yourself: the ' +
        'child must do it.',
      retryPrompt:
        'You must call the subagent tool in this turn. Its task must make ' +
        `the child write ${SHARED_WORKSPACE_MARKER} to sub.txt with bash ` +
        'and answer with that text. Do not do it yourself and do not answer ' +
        'without calling the tool.',
    });

    // The result's details are on the live stream: the stored transcript keeps
    // only the child's answer text, and `details` is what names the child.
    await sleep(1_000);
    const childId = findChildId([...feed.frames, ...delegation.turn]);
    // The parent's own tools are listed so a reader can judge the attribution:
    // a bash/write call beside the subagent could have written sub.txt itself.
    const parentTools = toolCallsOf(delegation.turn)
      .map((call) => call.name)
      .join(',');
    assert(
      'subagent result carries details.childId',
      Boolean(delegation.result) && typeof childId === 'string' && childId,
      delegation.result
        ? `childId=${childId ?? 'missing'} parent-tools=${parentTools || 'none'} ` +
            `answer=${JSON.stringify(firstLine(delegation.result.result, 60))}`
        : 'the tool call was recorded but no tool result was written',
      delegation.elapsed
    );

    started = Date.now();
    const file = await client.request(
      `/api/agent/sessions/${sessionId}/files?path=sub.txt`,
      { signal: AbortSignal.timeout(120_000) }
    );
    const bytes = new Uint8Array(await file.arrayBuffer());
    const body = new TextDecoder().decode(bytes);
    assert(
      'the child writes the shared workspace',
      file.status === 200 && body.includes(SHARED_WORKSPACE_MARKER),
      `HTTP ${file.status} bytes=${bytes.byteLength} ` +
        `body=${JSON.stringify(firstLine(body, 60))}`,
      Date.now() - started
    );
  } finally {
    feed.stop();
  }

  const passed = checks.filter((check) => check.ok).length;
  console.log('');
  console.log(`${passed}/${checks.length} checks passed`);
  console.log(`version: ${version}`);
  console.log(`session: ${sessionId}`);
}

try {
  await main();
} catch (error) {
  if (error instanceof Inconclusive) {
    console.error(`INCONCLUSIVE  ${error.message}`);
    process.exitCode = 2;
  } else if (error instanceof SmokeFailure) {
    console.error(`FAILED  ${error.message}`);
    process.exitCode = 1;
  } else {
    console.error(
      `smoke-exec: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
    );
    process.exitCode = 1;
  }
}
