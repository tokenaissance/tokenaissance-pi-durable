// The phase-1 bridge between the SQLite workspace and the container.
//
// Both stores are recording stubs, because the contract is a call count, not a
// filesystem: one workspace write and one container write per mutation, one
// container read per workspace miss, and a mirror failure that never turns into a
// tool failure. Deleting the mirror call (or making the miss throw) turns these
// red; the real Durable Objects are `workspace.test.ts`'s job.
import { describe, expect, it } from 'vitest';

import {
  WorkspaceBridge,
  type BridgeContainerFs,
  type BridgeLog,
  type BridgeWorkspaceFs,
} from '@/core/agent-runtime/workspace-bridge';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function enoent(path: string): Error {
  return Object.assign(
    new Error(`ENOENT: no such file or directory, '${path}'`),
    {
      code: 'ENOENT',
    }
  );
}

interface Recording {
  workspace: BridgeWorkspaceFs;
  container: BridgeContainerFs;
  /** One `operation:path` entry per call, in order. */
  workspaceCalls: string[];
  containerCalls: string[];
  workspaceFiles: Map<string, Uint8Array>;
  containerFiles: Map<string, Uint8Array>;
  containerWritesFail: { value: boolean };
}

function recording(): Recording {
  const workspaceFiles = new Map<string, Uint8Array>();
  const containerFiles = new Map<string, Uint8Array>();
  const workspaceCalls: string[] = [];
  const containerCalls: string[] = [];
  const containerWritesFail = { value: false };

  const workspace: BridgeWorkspaceFs = {
    readFile: async (path, encoding) => {
      workspaceCalls.push(`readFile:${path}`);
      const body = workspaceFiles.get(path);
      if (!body) throw enoent(path);
      return encoding === 'utf8' ? decoder.decode(body) : body;
    },
    writeFile: async (path, content) => {
      workspaceCalls.push(`writeFile:${path}`);
      workspaceFiles.set(
        path,
        typeof content === 'string' ? encoder.encode(content) : content
      );
    },
    rm: async (path) => {
      workspaceCalls.push(`rm:${path}`);
      workspaceFiles.delete(path);
    },
  };

  const container: BridgeContainerFs = {
    readFile: async (path) => {
      containerCalls.push(`readFile:${path}`);
      const body = containerFiles.get(path);
      if (!body) throw enoent(path);
      return body;
    },
    writeFile: async (path, content) => {
      containerCalls.push(`writeFile:${path}`);
      if (containerWritesFail.value) throw new Error('container is down');
      containerFiles.set(
        path,
        typeof content === 'string' ? encoder.encode(content) : content
      );
    },
    remove: async (path) => {
      containerCalls.push(`remove:${path}`);
      containerFiles.delete(path);
    },
  };

  return {
    workspace,
    container,
    workspaceCalls,
    containerCalls,
    workspaceFiles,
    containerFiles,
    containerWritesFail,
  };
}

describe('WorkspaceBridge', () => {
  it('writes the workspace and mirrors exactly once per mutation', async () => {
    const stub = recording();
    const bridge = new WorkspaceBridge({
      workspace: stub.workspace,
      container: stub.container,
    });

    await bridge.write('/workspace/a.txt', 'one');
    await bridge.edit('/workspace/a.txt', 'two');

    // One per side per mutation: the workspace is the source of truth, the
    // container is the best-effort mirror.
    expect(stub.workspaceCalls).toEqual([
      'writeFile:/workspace/a.txt',
      'writeFile:/workspace/a.txt',
    ]);
    expect(stub.containerCalls).toEqual([
      'writeFile:/workspace/a.txt',
      'writeFile:/workspace/a.txt',
    ]);
    expect(decoder.decode(stub.workspaceFiles.get('/workspace/a.txt'))).toBe(
      'two'
    );
    expect(decoder.decode(stub.containerFiles.get('/workspace/a.txt'))).toBe(
      'two'
    );
  });

  it('deletes on both sides exactly once', async () => {
    const stub = recording();
    stub.workspaceFiles.set('/workspace/old.txt', encoder.encode('old'));
    stub.containerFiles.set('/workspace/old.txt', encoder.encode('old'));
    const bridge = new WorkspaceBridge({
      workspace: stub.workspace,
      container: stub.container,
    });

    const result = await bridge.delete('/workspace/old.txt');

    expect(result).toEqual({ mirrored: true });
    expect(stub.workspaceCalls).toEqual(['rm:/workspace/old.txt']);
    expect(stub.containerCalls).toEqual(['remove:/workspace/old.txt']);
    expect(stub.workspaceFiles.has('/workspace/old.txt')).toBe(false);
    expect(stub.containerFiles.has('/workspace/old.txt')).toBe(false);
  });

  it('reads a bash-only file from the container on a workspace miss', async () => {
    const stub = recording();
    stub.containerFiles.set('/workspace/bash.txt', encoder.encode('from bash'));
    const bridge = new WorkspaceBridge({
      workspace: stub.workspace,
      container: stub.container,
    });

    expect(await bridge.readText('/workspace/bash.txt')).toBe('from bash');

    // One miss, one container read, then the copy lands in the workspace so the
    // next read is a hit.
    expect(stub.workspaceCalls).toEqual([
      'readFile:/workspace/bash.txt',
      'writeFile:/workspace/bash.txt',
    ]);
    expect(stub.containerCalls).toEqual(['readFile:/workspace/bash.txt']);
    expect(decoder.decode(stub.workspaceFiles.get('/workspace/bash.txt'))).toBe(
      'from bash'
    );
  });

  it('returns the tool result when the container mirror fails', async () => {
    const stub = recording();
    stub.containerWritesFail.value = true;
    const logs: Array<Parameters<BridgeLog>> = [];
    const bridge = new WorkspaceBridge({
      workspace: stub.workspace,
      container: stub.container,
      log: (event, data) => logs.push([event, data]),
    });

    const result = await bridge.write('/workspace/kept.txt', 'kept');

    // The workspace write landed; the mirror did not. That is a logged gap, not
    // a failed tool call.
    expect(result).toEqual({
      mirrored: false,
      error: 'container is down',
    });
    expect(decoder.decode(stub.workspaceFiles.get('/workspace/kept.txt'))).toBe(
      'kept'
    );
    // The mirror was attempted: deleting that call turns this red.
    expect(stub.containerCalls).toEqual(['writeFile:/workspace/kept.txt']);
    expect(logs).toEqual([
      [
        'computer.mirror_failed',
        {
          operation: 'write',
          path: '/workspace/kept.txt',
          reason: 'container is down',
        },
      ],
    ]);
  });

  it('does not treat a non-missing read error as a container miss', async () => {
    const stub = recording();
    const bridge = new WorkspaceBridge({
      workspace: {
        ...stub.workspace,
        readFile: async () => {
          throw Object.assign(new Error('permission denied'), {
            code: 'EACCES',
          });
        },
      },
      container: stub.container,
    });

    await expect(bridge.read('/workspace/private.txt')).rejects.toThrow(
      'permission denied'
    );
    // A broken workspace must not be papered over with a container copy.
    expect(stub.containerCalls).toEqual([]);
  });
});
