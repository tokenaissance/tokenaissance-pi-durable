import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { matchPermission } from '@/core/auth/rbac';
import { envConfigs } from '@/config';

import { authenticateAdmin } from '../admin/auth';
import { AdminError } from '../admin/types';
import {
  bridgeHealth,
  callBridge,
  VcsError,
  type BridgeCallContext,
} from './bridge';
import { exchangeToken } from './idp';
import { challengeMissingToken } from './policy';

/** Every tool names the permission it needs; the actor's RBAC roles decide. */
const TOOL_PERMISSIONS = {
  // No permission: liveness reveals nothing, and a caller that cannot do
  // anything else still deserves an answer to "are you there?".
  vcs_health: null,
  vcs_projects: 'vcs.read',
  vcs_status: 'vcs.read',
  vcs_auth_info: 'vcs.read',
  vcs_branch_create: 'vcs.write',
  vcs_lock: 'vcs.write',
  vcs_token: 'vcs.token',
} as const;

type ToolName = keyof typeof TOOL_PERMISSIONS;

function requirePermission(
  actor: { permissions: string[] },
  tool: ToolName
): void {
  const needed = TOOL_PERMISSIONS[tool];
  if (needed === null) return;
  if (!matchPermission(needed, actor.permissions))
    throw new VcsError(`missing permission ${needed}`, 403);
}

function errorResponse(error: unknown): Response {
  const status =
    error instanceof VcsError
      ? error.status
      : error instanceof AdminError
        ? error.status
        : 500;
  const message = error instanceof Error ? error.message : 'Unknown error';
  return new Response(JSON.stringify({ ok: false, error: message, status }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * The MCP surface for version control. It is a thin edge: the cluster's bridge
 * runs the CLI, and this process authenticates the caller, checks the
 * permission, and gives the call a request id both sides log.
 */
export async function handleVcsMcp(request: Request): Promise<Response> {
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  let tool: string | null = null;
  let actorId = 'anonymous';

  try {
    // Machine-only endpoint: cookies never authorize MCP calls.
    if (!request.headers.get('authorization'))
      throw new AdminError('Bearer token required', 401);
    const origin = request.headers.get('origin');
    if (origin && origin !== new URL(request.url).origin)
      throw new AdminError('Origin not allowed', 403);

    const actor = await authenticateAdmin(request);
    actorId = actor.userId;
    const ctx: BridgeCallContext = { requestId, actorId };
    // The caller's own credential: the subject of the exchange, never logged.
    const subjectToken =
      /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ??
      '';

    const handler = createMcpHandler(
      () => {
        const server = new McpServer(
          { name: 'vcs', title: 'Version control', version: '1.0.0' },
          {
            instructions:
              'Version control for this deployment. Paths are relative to the workspace the bridge owns; large transfers (clone, push) do not go through this server — ask for a scoped token and use the client directly.',
          }
        );

        const register = (
          name: ToolName,
          description: string,
          inputSchema: z.ZodRawShape,
          run: (args: any) => Promise<unknown>
        ) =>
          server.registerTool(
            name,
            { description, inputSchema: z.object(inputSchema).strict() },
            async (args: any) => {
              tool = name;
              try {
                requirePermission(actor, name);
                const data = await run(args);
                return {
                  content: [
                    { type: 'text' as const, text: JSON.stringify(data) },
                  ],
                  structuredContent: data as Record<string, unknown>,
                };
              } catch (error) {
                return {
                  isError: true,
                  content: [
                    {
                      type: 'text' as const,
                      text: JSON.stringify({
                        ok: false,
                        error:
                          error instanceof Error
                            ? error.message
                            : String(error),
                      }),
                    },
                  ],
                };
              }
            }
          );

        register(
          'vcs_health',
          'Report whether this endpoint, the bridge and the VCS are alive. Cheap: no repository access, no permission needed.',
          {},
          async () => {
            const bridge = await bridgeHealth();
            return {
              ok: bridge.reachable && bridge.backend === 'up',
              worker: 'up',
              bridge,
              idp_configured: Boolean(envConfigs.vcs_idp_token_endpoint),
              request_id: requestId,
            };
          }
        );
        register(
          'vcs_projects',
          'List the repositories this identity may reach.',
          {},
          () => callBridge('repository.list', {}, ctx)
        );
        register(
          'vcs_status',
          'Working-tree status of a repository checked out in the workspace.',
          { dir: z.string().describe('Workspace-relative directory') },
          ({ dir }) => callBridge('status', { dir }, ctx)
        );
        register(
          'vcs_branch_create',
          'Create a branch in a working copy in the workspace.',
          { dir: z.string(), name: z.string() },
          ({ dir, name }) => callBridge('branch.create', { dir, name }, ctx)
        );
        register(
          'vcs_lock',
          'Acquire, release or inspect the lock on paths whose content cannot be merged.',
          {
            dir: z.string(),
            action: z.enum(['acquire', 'release', 'status']),
            paths: z.array(z.string()).default([]),
          },
          ({ dir, action, paths }) =>
            callBridge(`lock.${action}`, { dir, paths }, ctx)
        );
        register(
          'vcs_token',
          'Exchange the caller token for a partition-scoped VCS token (RFC 8693). The result is a credential: hand it to the client, never log it.',
          { partition: z.string().default(''), scope: z.string().optional() },
          ({ partition, scope }) =>
            exchangeToken(subjectToken, { partition, scope })
        );
        register(
          'vcs_auth_info',
          'Report which identity the backend is authenticated as.',
          {},
          () => callBridge('auth.info', {}, ctx)
        );

        return server;
      },
      { maxRequestBodySize: 2_000_000 }
    );

    const response = await handler.fetch(request);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('x-request-id', requestId);
    return response;
  } catch (error) {
    const response = errorResponse(error);
    if (response.status === 401)
      response.headers.set(
        'WWW-Authenticate',
        challengeMissingToken(new URL(request.url).origin)
      );
    response.headers.set('x-request-id', requestId);
    return response;
  } finally {
    // One JSON line per call, with the id the bridge logs too.
    console.log(
      JSON.stringify({
        svc: 'edge',
        msg: 'mcp',
        request_id: requestId,
        actor_id: actorId,
        tool,
        ms: Date.now() - startedAt,
        app: envConfigs.app_name,
      })
    );
  }
}
