// The workspace file tools — the Pi adapter, its replay map, and the gate that
// decides whether the extension exists at all.
//
// What is real here: `createPiTools()`' declarations and dispatcher, the arg
// schemas, and the routing between a tool call and a conversation's client. What
// is fake: the workspace itself. The Durable Object and its SQLite are covered by
// `tests/workers/workspace.test.ts`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computerAllowedFor } from '@/server/agent/computer-gate';
import type { LazyWorkspaceClient } from '@cloudflare/computer';

import { workspaceName } from '@/core/agent-runtime/addressing';
import {
  createWorkspaceTools,
  REPLAY_SAFE,
  toWorkspaceToolRegistration,
  WORKSPACE_EXTENSION,
  WorkspaceToolbox,
  workspaceToolExtension,
} from '@/core/agent-runtime/workspace-tools';

const SAFE = ['read', 'ls', 'find', 'grep', 'write', 'delete'];

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

interface InvokableTool {
  name: string;
  replay?: 'safe' | 'unsafe';
  execute(
    args: unknown,
    api: { callId: string; conversationId: string | number },
    context: { abortSignal?: AbortSignal }
  ): Promise<ToolResult>;
}

function invokable(tool: unknown): InvokableTool {
  return tool as InvokableTool;
}

function byName(tools: readonly unknown[], name: string): InvokableTool {
  const found = tools.find((tool) => (tool as { name?: string }).name === name);
  assert.ok(found, `missing tool ${name}`);
  return invokable(found);
}

/** A binding-shaped value: the toolbox only checks presence before a call. */
function fakeNamespace(): DurableObjectNamespace {
  return {} as DurableObjectNamespace;
}

/** A workspace client with `files` at absolute paths. */
function fakeClient(
  files: Record<string, string>,
  onRead?: (path: string) => void
): LazyWorkspaceClient {
  const encoder = new TextEncoder();
  const stat = (path: string) => {
    const text = files[path];
    if (text === undefined) {
      throw Object.assign(new Error(`ENOENT: no such file, '${path}'`), {
        code: 'ENOENT',
      });
    }
    return {
      size: encoder.encode(text).byteLength,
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
      onRead?.(path);
      const bytes = encoder.encode(files[path] ?? '');
      const start = options?.byteOffset ?? 0;
      const end =
        options?.byteLength === undefined
          ? bytes.byteLength
          : start + options.byteLength;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(start, end));
          controller.close();
        },
      });
    },
    writeFile: async () => {},
    mkdir: async () => {},
    rm: async () => {},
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

const noWorkspace = {
  workspaceFor: async () => {
    throw new Error('the test must not dial a workspace');
  },
};

test('the replay map is exactly the six safe tools; edit is unsafe', () => {
  assert.deepEqual([...REPLAY_SAFE].sort(), [...SAFE].sort());

  for (const name of [...SAFE, 'edit']) {
    const tool = toWorkspaceToolRegistration(
      { name, description: name, parameters: { type: 'object' } },
      async () => ({ content: [], isError: false })
    );
    assert.equal(
      tool.replay,
      name === 'edit' ? 'unsafe' : 'safe',
      `${name} replay`
    );
  }

  // The set `createPiTools` actually declares carries the same map.
  const tools = createWorkspaceTools(noWorkspace);
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'delete',
    'edit',
    'find',
    'grep',
    'ls',
    'read',
    'write',
  ]);
  assert.equal(invokable(byName(tools, 'read')).replay, 'safe');
  assert.equal(invokable(byName(tools, 'edit')).replay, 'unsafe');
});

test('the gate needs the switch and a named user; an empty allowlist is nobody', () => {
  const user = { userId: 'user-1', email: 'person@example.com' };

  assert.equal(
    computerAllowedFor({
      enabled: 'false',
      allowlist: 'person@example.com',
      ...user,
    }),
    false
  );
  assert.equal(
    computerAllowedFor({ enabled: 'true', allowlist: '', ...user }),
    false
  );
  assert.equal(
    computerAllowedFor({
      enabled: 'true',
      allowlist: ' Person@Example.com , other@example.com',
      ...user,
    }),
    true
  );
  assert.equal(
    computerAllowedFor({ enabled: 'true', allowlist: 'user-1', ...user }),
    true
  );
  assert.equal(
    computerAllowedFor({ enabled: 'true', allowlist: 'someone-else', ...user }),
    false
  );
});

test('read delegates with the call id and the abort signal unchanged', async () => {
  const calls: Array<{
    call: { id: string; name: string; arguments?: unknown };
    context: { abortSignal?: AbortSignal };
  }> = [];
  const tool = toWorkspaceToolRegistration(
    {
      name: 'read',
      description: 'read a file',
      parameters: { type: 'object' },
    },
    async (call, context) => {
      calls.push({ call, context });
      return { content: [{ type: 'text', text: 'ok' }], isError: false };
    }
  );
  const controller = new AbortController();

  const result = await invokable(tool).execute(
    { path: 'README.md' },
    { callId: 'call-42', conversationId: '7' },
    { abortSignal: controller.signal }
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].call, {
    id: 'call-42',
    name: 'read',
    arguments: { path: 'README.md' },
  });
  assert.equal(calls[0].context.abortSignal, controller.signal);
  assert.deepEqual(result, {
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
  });
});

test('a read reaches the conversation workspace, and a miss is an error', async () => {
  const readPaths: string[] = [];
  const tools = createWorkspaceTools({
    workspaceFor: async () => ({
      client: fakeClient({ '/workspace/hello.txt': 'hello' }, (path) =>
        readPaths.push(path)
      ),
    }),
  });
  const read = byName(tools, 'read');

  const found = await read.execute(
    { path: 'hello.txt' },
    { callId: 'call-1', conversationId: '7' },
    {}
  );
  assert.equal(found.isError, false);
  assert.match(found.content[0]?.text ?? '', /hello/);
  assert.deepEqual(readPaths, ['/workspace/hello.txt']);

  const missing = await read.execute(
    { path: 'missing.txt' },
    { callId: 'call-2', conversationId: '7' },
    {}
  );
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]?.text ?? '', /not found/i);
});

test('the extension is not built without WORKSPACE or with the gate closed', () => {
  const open = () => {
    throw new Error('the test must not dial a workspace');
  };
  const unbound = new WorkspaceToolbox({
    env: {},
    userId: 'user-1',
    workspaceConversation: async (id) => id,
    openWorkspace: open,
  });
  assert.equal(
    workspaceToolExtension({ allowed: true, toolbox: unbound }),
    null
  );

  const bound = new WorkspaceToolbox({
    env: { WORKSPACE: fakeNamespace() },
    userId: 'user-1',
    workspaceConversation: async (id) => id,
    openWorkspace: open,
  });
  assert.equal(
    workspaceToolExtension({ allowed: false, toolbox: bound }),
    null
  );

  const extension = workspaceToolExtension({ allowed: true, toolbox: bound });
  assert.equal(extension?.name, WORKSPACE_EXTENSION);
  assert.deepEqual(extension?.tools?.map((tool) => tool.name).sort(), [
    'delete',
    'edit',
    'find',
    'grep',
    'ls',
    'read',
    'write',
  ]);
});

test('one client per owner conversation: reused, and a child uses its parent', async () => {
  const dialled: string[] = [];
  const toolbox = new WorkspaceToolbox({
    env: { WORKSPACE: fakeNamespace() },
    userId: 'user-1',
    // The durable mapping `AgentSession.workspaceConversation` provides.
    workspaceConversation: async (id) => (id === 'child' ? 'a' : id),
    openWorkspace: (name) => {
      dialled.push(name);
      return fakeClient({});
    },
  });
  const read = byName(toolbox.registrations(), 'read');

  for (const conversationId of ['a', 'a', 'child', 'b']) {
    await read.execute(
      { path: 'nothing.txt' },
      { callId: 'c', conversationId },
      {}
    );
  }

  assert.deepEqual(dialled, [
    workspaceName('user-1', 'a'),
    workspaceName('user-1', 'b'),
  ]);

  toolbox.dispose();
  toolbox.dispose();
});
