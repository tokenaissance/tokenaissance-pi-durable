// The phase-1 wiring around the workspace file tools.
//
// `workspace-tools.test.ts` proves the declarations and the routing; this file
// proves what the call wrapper adds: a mutation is mirrored into the container
// exactly once, a container-only file is imported on a read miss, a failed
// mirror is logged and never fails the tool, and an unflagged conversation never
// builds the extension at all.
//
// The two ports are recording fakes for the same reason as
// `tests/workers/workspace-bridge.test.ts`: the contract is a call count. The
// container fake is shaped like `SandboxStub`, not like a second workspace
// client, so a wrong side of the bridge fails here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LazyWorkspaceClient } from '@cloudflare/computer';

import type { BridgeContainerFs } from '@/core/agent-runtime/workspace-bridge';
import {
  createWorkspaceTools,
  WorkspaceToolbox,
  workspaceToolExtension,
  type WorkspaceClientRef,
} from '@/core/agent-runtime/workspace-tools';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

interface InvokableTool {
  name: string;
  execute(
    args: unknown,
    api: { callId: string; conversationId: string | number },
    context: { abortSignal?: AbortSignal }
  ): Promise<ToolResult>;
}

function byName(tools: readonly unknown[], name: string): InvokableTool {
  const found = tools.find((tool) => (tool as { name?: string }).name === name);
  assert.ok(found, `missing tool ${name}`);
  return found as InvokableTool;
}

function enoent(path: string): Error {
  return Object.assign(
    new Error(`ENOENT: no such file or directory, '${path}'`),
    { code: 'ENOENT' }
  );
}

/** A workspace client with files at absolute paths, recording nothing yet. */
function fakeClient(files: Map<string, Uint8Array>): LazyWorkspaceClient {
  const stat = (path: string) => {
    const body = files.get(path);
    if (!body) throw enoent(path);
    return {
      size: body.byteLength,
      mtime: 0,
      mode: 0o644,
      isFile: true,
      isDirectory: false,
      isSymbolicLink: false,
    };
  };
  const fs = {
    lstat: async (path: string) => stat(path),
    stat: async (path: string) => stat(path),
    readFile: async (
      path: string,
      options?: { byteOffset?: number; byteLength?: number }
    ) => {
      const body = files.get(path);
      if (!body) throw enoent(path);
      const start = options?.byteOffset ?? 0;
      const end =
        options?.byteLength === undefined
          ? body.byteLength
          : start + options.byteLength;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body.slice(start, end));
          controller.close();
        },
      });
    },
    writeFile: async (path: string, content: string | Uint8Array) => {
      files.set(
        path,
        typeof content === 'string' ? encoder.encode(content) : content
      );
    },
    mkdir: async () => {},
    rm: async (path: string) => {
      files.delete(path);
    },
    find: async () => [],
    grep: async () => [],
    readdir: async () => [],
    exists: async () => true,
  };
  return {
    fs,
    [Symbol.dispose]() {},
  } as unknown as LazyWorkspaceClient;
}

interface RecordingContainer {
  container: BridgeContainerFs;
  /** One `operation:path` entry per RPC, in order. */
  calls: string[];
  files: Map<string, Uint8Array>;
  writesFail: { value: boolean };
}

function recordingContainer(): RecordingContainer {
  const calls: string[] = [];
  const files = new Map<string, Uint8Array>();
  const writesFail = { value: false };
  const container: BridgeContainerFs = {
    readFile: async (path) => {
      calls.push(`readFile:${path}`);
      const body = files.get(path);
      if (!body) throw enoent(path);
      return body;
    },
    writeFile: async (path, content) => {
      calls.push(`writeFile:${path}`);
      if (writesFail.value) throw new Error('container is down');
      files.set(
        path,
        typeof content === 'string' ? encoder.encode(content) : content
      );
    },
    remove: async (path) => {
      calls.push(`remove:${path}`);
      files.delete(path);
    },
  };
  return { container, calls, files, writesFail };
}

function toolsFor(ref: WorkspaceClientRef): InvokableTool[] {
  return createWorkspaceTools({
    workspaceFor: async () => ref,
  }).map((tool) => tool as unknown as InvokableTool);
}

test('a workspace write is mirrored into the container exactly once', async () => {
  const workspaceFiles = new Map<string, Uint8Array>();
  const container = recordingContainer();

  const write = byName(
    toolsFor({
      client: fakeClient(workspaceFiles),
      container: container.container,
    }),
    'write'
  );
  const result = await write.execute(
    { path: 'notes.txt', content: 'hello' },
    { callId: 'call-1', conversationId: '7' },
    {}
  );

  assert.equal(result.isError, false);
  // Authoritative copy in the workspace, one best-effort copy in the container.
  assert.equal(
    decoder.decode(workspaceFiles.get('/workspace/notes.txt')),
    'hello'
  );
  assert.deepEqual(container.calls, ['writeFile:/workspace/notes.txt']);
  assert.equal(
    decoder.decode(container.files.get('/workspace/notes.txt')),
    'hello'
  );
});

test('a container-only file read through a workspace tool is imported and returned', async () => {
  const workspaceFiles = new Map<string, Uint8Array>();
  const container = recordingContainer();
  container.files.set('/workspace/bash.txt', encoder.encode('from bash'));

  const read = byName(
    toolsFor({
      client: fakeClient(workspaceFiles),
      container: container.container,
    }),
    'read'
  );
  const result = await read.execute(
    { path: 'bash.txt' },
    { callId: 'call-2', conversationId: '7' },
    {}
  );

  assert.equal(result.isError, false);
  assert.match(result.content[0]?.text ?? '', /from bash/);
  // One miss, one container read, one write back into the workspace; the
  // retried stat/read then hit locally.
  assert.deepEqual(container.calls, ['readFile:/workspace/bash.txt']);
  assert.equal(
    decoder.decode(workspaceFiles.get('/workspace/bash.txt')),
    'from bash'
  );
});

test('a workspace read hit never touches the container', async () => {
  const workspaceFiles = new Map<string, Uint8Array>();
  workspaceFiles.set('/workspace/local.txt', encoder.encode('local'));
  const container = recordingContainer();

  const read = byName(
    toolsFor({
      client: fakeClient(workspaceFiles),
      container: container.container,
    }),
    'read'
  );
  const result = await read.execute(
    { path: 'local.txt' },
    { callId: 'call-3', conversationId: '7' },
    {}
  );

  assert.equal(result.isError, false);
  assert.match(result.content[0]?.text ?? '', /local/);
  assert.deepEqual(container.calls, []);
});

test('a failed mirror logs computer.mirror_failed and still returns the tool result', async () => {
  const workspaceFiles = new Map<string, Uint8Array>();
  const container = recordingContainer();
  container.writesFail.value = true;

  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  let result: ToolResult;
  try {
    const write = byName(
      toolsFor({
        client: fakeClient(workspaceFiles),
        container: container.container,
      }),
      'write'
    );
    result = await write.execute(
      { path: 'kept.txt', content: 'kept' },
      { callId: 'call-4', conversationId: '7' },
      {}
    );
  } finally {
    console.log = original;
  }

  // The workspace write landed, so the tool call succeeded; the mirror was
  // attempted and its failure is a diagnostic, not an error.
  assert.equal(result.isError, false);
  assert.equal(
    decoder.decode(workspaceFiles.get('/workspace/kept.txt')),
    'kept'
  );
  assert.deepEqual(container.calls, ['writeFile:/workspace/kept.txt']);
  const mirror = logs
    .map((line) => JSON.parse(line) as { event?: string; reason?: string })
    .find((entry) => entry.event === 'computer.mirror_failed');
  assert.ok(mirror, 'expected a computer.mirror_failed log');
  assert.equal(mirror.reason, 'container is down');
});

test('the flag off builds no workspace extension; the flag on does', () => {
  let dialled = 0;
  const toolbox = new WorkspaceToolbox({
    env: { WORKSPACE: {} as DurableObjectNamespace },
    userId: 'user-1',
    workspaceConversation: async (id) => id,
    openWorkspace: () => {
      dialled += 1;
      return fakeClient(new Map());
    },
  });

  // This is the submit path's decision: a closed gate installs nothing, so no
  // tool call can reach a workspace object.
  assert.equal(workspaceToolExtension({ allowed: false, toolbox }), null);
  assert.equal(dialled, 0);

  const extension = workspaceToolExtension({ allowed: true, toolbox });
  assert.equal(extension?.name, 'workspace');
  assert.equal(dialled, 0, 'building the extension must not dial a workspace');
  toolbox.dispose();
});
