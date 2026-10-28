import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { envConfigs } from '@/config';

import { oauthDeps } from '../oauth/deps';
import { OAuthError, splitScopes, type TokenClaims } from '../oauth/domain';
import { exchangeForLore, verifyMcpToken } from '../oauth/use-cases';
import { authzHealth, VcsError } from './authz';
import {
  challengeInsufficientScope,
  challengeMissingToken,
  issuerOf,
} from './policy';

/**
 * The authority each tool needs. `vcs_health` needs none — liveness reveals
 * nothing, and a caller that cannot do anything else still deserves an answer
 * to "are you there?". `vcs_auth` needs write, because the lore JWT it hands
 * back grants write.
 */
const TOOL_SCOPES: Record<string, string | null> = {
  vcs_health: null,
  vcs_auth: 'lore:write',
};

/**
 * Scopes granted before the move to `lore:*`. A token minted against the old
 * vocabulary still proves the same authority, so it keeps working here; the
 * exchange use case applies the same rule.
 */
const COMPATIBLE_SCOPES: Record<string, string[]> = {
  'lore:write': ['vcs.auth'],
};

type ToolName = keyof typeof TOOL_SCOPES;

function hasScope(claims: TokenClaims, needed: string): boolean {
  const scopes = splitScopes(claims.scope);
  if (scopes.includes(needed)) return true;
  return (COMPATIBLE_SCOPES[needed] ?? []).some((scope) =>
    scopes.includes(scope)
  );
}

/** The access token of an `Authorization: Bearer …` header, if any. */
function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization')?.trim() ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() || null;
}

/**
 * The strongest scope any JSON-RPC `tools/call` in the request needs. A batch
 * may contain several calls; checking only the first would skip the edge gate
 * for a later privileged tool.
 */
async function requestedScope(request: Request): Promise<string | null> {
  try {
    const body = (await request.clone().json()) as unknown;
    const messages = Array.isArray(body) ? body : [body];
    let required: string | null = null;
    for (const message of messages) {
      const call = message as {
        method?: string;
        params?: { name?: unknown };
      } | null;
      if (
        call?.method === 'tools/call' &&
        typeof call.params?.name === 'string'
      ) {
        const scope = TOOL_SCOPES[call.params.name] ?? null;
        if (scope) required = scope;
      }
    }
    return required;
  } catch {
    return null;
  }
}

function errorResponse(error: unknown): Response {
  const status =
    error instanceof OAuthError
      ? error.status
      : error instanceof VcsError
        ? error.status
        : 500;
  const message = error instanceof Error ? error.message : 'Unknown error';
  const body =
    error instanceof OAuthError
      ? { ok: false, error: message, status, code: error.code }
      : { ok: false, error: message, status };
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

/**
 * The MCP surface for version control, user plane. It is a thin edge: this
 * process authenticates the caller with an OAuth access token (`aud=mcp`),
 * checks the scope the tool needs, and gives the call a request id. The
 * cluster `vcs-authz` edge answers `vcs_health`.
 *
 * OAuth only: this endpoint never accepts an admin agent key. Admin automation
 * keeps authenticating the admin MCP, not this one.
 */
export async function handleVcsMcp(request: Request): Promise<Response> {
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const issuer = issuerOf(request);
  let tool: string | null = null;
  let actorId = 'anonymous';
  let azp: string | null = null;
  let scope: string | null = null;
  let requiredScope: string | null = null;

  try {
    // Browser cookies never authorize MCP calls.
    const origin = request.headers.get('origin');
    if (origin && origin !== issuerOf(request))
      throw new VcsError('Origin not allowed', 403);

    const accessToken = bearerToken(request);
    if (!accessToken)
      throw new OAuthError('invalid_token', 401, 'Bearer token required');

    // Signature, expiry, issuer and audience (`aud=mcp`) all belong to the
    // use case; the adapter only turns its failure into a 401 challenge.
    const claims = await verifyMcpToken(oauthDeps(), accessToken);
    actorId = claims.sub;
    azp = claims.azp;
    scope = claims.scope ?? null;

    requiredScope = await requestedScope(request);
    if (requiredScope && !hasScope(claims, requiredScope))
      throw new OAuthError(
        'insufficient_scope',
        403,
        `missing scope ${requiredScope}`
      );

    const handler = createMcpHandler(
      () => {
        const server = new McpServer(
          { name: 'vcs', title: 'Version control', version: '1.0.0' },
          {
            instructions:
              'Version control for this deployment. Paths are relative to the workspace the VCS client owns; large transfers (clone, push) do not go through this server — ask for a scoped token with vcs_auth and use the client directly.',
          }
        );

        const register = (
          name: ToolName,
          description: string,
          inputSchema: z.ZodRawShape,
          run: () => Promise<unknown>
        ) =>
          server.registerTool(
            name,
            { description, inputSchema: z.object(inputSchema).strict() },
            async () => {
              tool = name;
              try {
                const data = await run();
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
          'Report whether this endpoint, vcs-authz and the VCS are alive. Cheap: no repository access, no scope needed.',
          {},
          async () => {
            const authz = await authzHealth();
            return {
              ok: authz.reachable && authz.backend === 'up',
              worker: 'up',
              authz,
              auth_configured: authz.configured,
              request_id: requestId,
            };
          }
        );
        register(
          'vcs_auth',
          'Exchange the OAuth access token for a short-lived lore token (aud=lore-service) signed by this deployment (JWKS). The result is a credential: hand it to the client, never log it.',
          {},
          () =>
            exchangeForLore(oauthDeps(), {
              accessToken,
              requiredScope: 'lore:write',
            })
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
    if (response.status === 401) {
      const supplied = (request.headers.get('authorization') ?? '').trim();
      response.headers.set(
        'WWW-Authenticate',
        /^Bearer\s+/i.test(supplied)
          ? `Bearer error="invalid_token", resource_metadata="${issuer}/.well-known/oauth-protected-resource"`
          : challengeMissingToken(issuer)
      );
    } else if (response.status === 403 && requiredScope)
      response.headers.set(
        'WWW-Authenticate',
        challengeInsufficientScope(issuer, requiredScope)
      );
    response.headers.set('x-request-id', requestId);
    return response;
  } finally {
    // One JSON line per call, with the id the Worker logs too.
    console.log(
      JSON.stringify({
        svc: 'edge',
        msg: 'mcp',
        request_id: requestId,
        actor_id: actorId,
        azp,
        scope,
        tool,
        ms: Date.now() - startedAt,
        app: envConfigs.app_name,
      })
    );
  }
}
