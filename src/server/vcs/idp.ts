import { envConfigs } from '@/config';

import { VcsError } from './bridge';

export interface ScopedToken {
  access_token: string;
  token_type: string;
  expires_in: number | null;
  resource: string | null;
}

/**
 * RFC 8693: trade the caller's own token for one scoped to a single partition.
 *
 * The subject token is the caller's, which is exactly why this happens here and
 * not in the bridge: the bridge never holds a user credential, and the token it
 * would produce would be attributable to the service rather than the agent.
 */
export async function exchangeToken(
  subjectToken: string,
  options: { partition?: string; scope?: string } = {}
): Promise<ScopedToken> {
  const endpoint = envConfigs.vcs_idp_token_endpoint;
  if (!endpoint)
    throw new VcsError(
      'token exchange is not configured: set VCS_IDP_TOKEN_ENDPOINT',
      503
    );
  if (!subjectToken)
    throw new VcsError('vcs_token needs the caller bearer token', 401);

  const template = envConfigs.vcs_resource_template;
  const partition = options.partition ?? '';
  if (!partition && !template)
    throw new VcsError(
      'pass `partition`, or set VCS_RESOURCE_TEMPLATE to scope the token',
      400
    );

  const form = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: subjectToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    audience: envConfigs.vcs_audience || 'vcs',
  });
  const resource = template.replace('{id}', encodeURIComponent(partition));
  if (template) form.set('resource', resource);
  if (options.scope) form.set('scope', options.scope);

  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
  };
  if (envConfigs.vcs_idp_client_id) {
    headers.authorization = `Basic ${btoa(
      `${envConfigs.vcs_idp_client_id}:${envConfigs.vcs_idp_client_secret}`
    )}`;
  }

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new VcsError(
      `identity provider unreachable: ${(error as Error).message}`
    );
  }

  const body = (await response.json().catch(() => ({}))) as Record<string, any>;
  if (!response.ok) {
    const detail = body.error_description ? ` — ${body.error_description}` : '';
    throw new VcsError(
      `token exchange failed (${response.status}): ${body.error ?? 'unknown'}${detail}`,
      502
    );
  }
  return {
    access_token: body.access_token,
    token_type: body.token_type ?? 'Bearer',
    expires_in: body.expires_in ?? null,
    resource: template ? resource : null,
  };
}
