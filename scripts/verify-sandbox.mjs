#!/usr/bin/env node
/**
 * Container paths, against a real container.
 *
 * `@cloudflare/vitest-pool-workers` runs workerd without Docker, so `ctx.container` is null
 * there; `wrangler dev` does start one (Cloudflare documents local containers as supported,
 * FUSE included). This script boots `tests/sandbox-worker.ts` — a Worker with no product
 * surface — and asserts the four things only a container can answer:
 *
 *   1. exec writes a file in /workspace and runs with HOME set there;
 *   2. syncUp copies it to R2 and reports the bytes;
 *   3. destroying the container empties the disk (the platform's promise);
 *   4. syncDown brings the file back, byte for byte;
 *   5. stopping a run kills the command it started (no `ps` in the image: read /proc);
 *   6. `read` accepts the text files and refuses the binary ones, by type;
 *   7. the workspace has a measurable size.
 *
 * Usage: pnpm verify:sandbox   (needs Docker; ~2 min the first time, for the image build)
 */
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = Number(process.env.SANDBOX_VERIFY_PORT ?? 8799);
const BASE = `http://127.0.0.1:${PORT}`;
const SESSION = 'verify';

const post = async (path, body = {}) => {
  const response = await fetch(`${BASE}${path}?session=${SESSION}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.json();
};
const get = async (path) =>
  (await fetch(`${BASE}${path}?session=${SESSION}`)).json();

const failures = [];
const check = (label, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${label}`);
    return;
  }
  failures.push(label);
  console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
};

// A missing Docker daemon used to surface as "wrangler dev did not become ready"
// after six minutes of waiting — the tool answered a question nobody asked. Ask
// Docker first, and say what to do about it.
const docker = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
  encoding: 'utf8',
  timeout: 15_000,
});
if (docker.status !== 0 || !String(docker.stdout).trim()) {
  const detail = String(docker.stderr || docker.error?.message || '').trim();
  console.error('· no Docker daemon: the container checks need one.');
  if (detail.split('\n')[0]) console.error(`  ${detail.split('\n')[0]}`);
  console.error(
    '  Start Docker Desktop or OrbStack and run this again. On CI the `Verify' +
      ' sandbox` workflow asserts `docker info` first for the same reason.'
  );
  process.exit(1);
}

const child = spawn(
  'npx',
  [
    'wrangler',
    'dev',
    '--config',
    'wrangler.sandbox-test.jsonc',
    '--port',
    String(PORT),
    '--local',
  ],
  {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
    // Its own process group: `wrangler dev` spawns node, workerd and esbuild, and killing
    // only the parent left them holding the pipes — on CI the checks passed and the job then
    // ran until the 25-minute timeout and was cancelled.
    detached: true,
  }
);
// Keep the tail of wrangler's output whether or not VERBOSE is set: when boot
// fails, its last lines are the diagnosis, and printing them beats a timeout.
const tail = [];
const remember = (chunk) => {
  tail.push(String(chunk));
  if (tail.length > 40) tail.shift();
};
child.stdout.on('data', (chunk) => {
  remember(chunk);
  if (process.env.VERBOSE) process.stdout.write(chunk);
});
child.stderr.on('data', (chunk) => {
  remember(chunk);
  if (process.env.VERBOSE) process.stderr.write(chunk);
});

const signalGroup = (signal) => {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    // Already gone, or the group never formed.
  }
};

const stop = async () => {
  if (child.exitCode !== null) return;
  signalGroup('SIGTERM');
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    if (child.exitCode !== null) return;
  }
  signalGroup('SIGKILL');
  await sleep(250);
};

try {
  console.log(
    `· booting wrangler dev on ${BASE} (docker builds the image once)`
  );
  let ready = false;
  for (let i = 0; i < 180; i++) {
    await sleep(2000);
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {}
    if (child.exitCode !== null) break;
  }
  if (!ready) {
    const exited = child.exitCode;
    const why = exited === null ? 'timed out' : `exited with ${exited}`;
    const excerpt = tail.join('').trim().split('\n').slice(-12).join('\n');
    throw new Error(
      `wrangler dev did not become ready (${why})` +
        (excerpt ? `\n--- wrangler output ---\n${excerpt}` : '')
    );
  }

  console.log('1. exec writes into /workspace');
  const write = await post('/exec', {
    argv: [
      'sh',
      '-c',
      "mkdir -p notes && printf 'kept' > notes/state.txt && echo $HOME && cat notes/state.txt",
    ],
  });
  check(
    'exec exits 0',
    write.exitCode === 0,
    JSON.stringify(write).slice(0, 200)
  );
  check(
    'stdout carries the file content',
    String(write.stdout).includes('kept'),
    write.stdout
  );
  check(
    'HOME is /workspace',
    String(write.stdout).includes('/workspace'),
    write.stdout
  );

  console.log('2. syncUp copies it to R2');
  const up = await post('/sync-up');
  check('at least one file copied', up.files >= 1, JSON.stringify(up));
  check('bytes reported', up.bytes > 0, JSON.stringify(up));

  console.log('3. destroying the container empties the disk');
  await post('/stop');
  const afterStop = await post('/exec', {
    argv: ['sh', '-c', 'ls notes 2>&1 || true'],
  });
  check(
    'the file is gone from the fresh disk',
    !String(afterStop.stdout).includes('state.txt'),
    afterStop.stdout
  );

  console.log('4. syncDown brings it back');
  const down = await post('/sync-down');
  check('restore reports the file', down.files >= 1, JSON.stringify(down));
  const read = await post('/exec', {
    argv: ['sh', '-c', 'cat notes/state.txt'],
  });
  check(
    'content survives the round trip',
    String(read.stdout).includes('kept'),
    read.stdout
  );

  console.log('5. stopping a run stops the command it started');
  // pi's `ExecutionEnv` gives a running command a timeout but no cancellation, so
  // before `killAll` existed "stop" stopped the model and left `sleep` running until
  // the command's own timeout. This is the assertion that it now stops.
  const marker = 'verify-abort-marker';
  await post('/spawn', {
    argv: ['sh', '-c', `sleep 120; echo ${marker}-done`],
  });
  await sleep(1000);
  const before = await post('/ps', { marker });
  check(
    'the command is running before the abort',
    Number(before.count) >= 1,
    JSON.stringify(before)
  );
  const killed = await post('/abort');
  check(
    'the abort signalled it',
    Number(killed.killed) >= 1,
    JSON.stringify(killed)
  );
  await sleep(500);
  const after = await post('/ps', { marker });
  check(
    'the command is gone after the abort',
    Number(after.count) === 0,
    JSON.stringify(after)
  );

  console.log('6. `read` decides by file type, not by hope');
  // The matrix a user actually produces: text in two encodings, an empty file, a
  // character split by the 8 KiB sniff boundary, and the binary formats a model is
  // most likely to be pointed at. Written with python3 — it is in the image, and it
  // writes exact bytes without shell quoting games.
  const put = (name, body) =>
    post('/exec', {
      argv: ['python3', '-c', `open('/workspace/${name}','wb').write(${body})`],
    });

  await put('notes.txt', "b'alpha\\nbeta\\n'");
  await put('zh.txt', "('\\u4e2d\\u6587\\n' * 2).encode('utf-8')");
  await put('empty.txt', "b''");
  // 8 KiB minus two ASCII bytes, then a 3-byte character that the cutoff splits.
  await put(
    'edge.txt',
    "b'a' * (8192 - 2) + '\\u4e2d'.encode('utf-8') + b'\\n'"
  );
  await put('image.png', "bytes.fromhex('89504e470d0a1a0a0000000d49484452')");
  await put('doc.pdf', "b'%PDF-1.4\\n%\\xe2\\xe3\\xcf\\xd3\\n1 0 obj<<>>'");
  await put('bundle.zip', "bytes.fromhex('504b0304000011223344')");
  await put('run.elf', "b'\\x7fELF\\x02\\x01\\x01\\x00'");
  await put('data.gz', "bytes.fromhex('1f8b0800') + b'compressed'");

  // [file, expected newline count when it is text, or null when it must be refused]
  const reads = [
    ['notes.txt', 2],
    ['zh.txt', 2],
    ['empty.txt', 0],
    ['edge.txt', 1],
    ['image.png', null],
    ['doc.pdf', null],
    ['bundle.zip', null],
    ['run.elf', null],
    ['data.gz', null],
  ];

  for (const [name, newlines] of reads) {
    const result = await post('/read-lines', { path: name });
    if (newlines === null) {
      check(
        `${name} is refused as binary`,
        result.ok === false &&
          result.code === 'invalid' &&
          new RegExp(`${name}: binary file \\([1-9][0-9]* bytes\\)`).test(
            String(result.error)
          ),
        JSON.stringify(result)
      );
    } else {
      check(
        `${name} reads as text`,
        result.ok === true && result.newlines === newlines,
        JSON.stringify(result)
      );
    }
  }

  console.log('7. the workspace has a measurable size');
  const size = await get('/size');
  check(
    'size is a positive number',
    Number(size.bytes) > 0,
    JSON.stringify(size)
  );
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
  console.error('· verification aborted:', error);
} finally {
  await stop();
}

if (failures.length) {
  console.error(`\n${failures.length} container check(s) failed`);
  process.exit(1);
}
console.log('\nall container checks passed');
// Explicit exit: any inherited pipe from the dev server would otherwise keep the event loop
// alive, which is what turned a passing run into a cancelled CI job.
process.exit(0);
