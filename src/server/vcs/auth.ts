import { envConfigs } from '@/config';

import { callBridge, VcsError, type BridgeCallContext } from './bridge';

export interface AuthCredential {
  token: string;
  token_type: string;
  user_id: string;
  resource: string;
  expires_at: string | null;
  auth_url: string;
}

/**
 * Authenticate the caller against the VCS and return the identity token it
 * stored.
 *
 * The bridge does the work with the VCS CLI (`auth login` then `auth info
 * --with-identity-token`), because the CLI already knows how to talk to the auth
 * service, cache the identity, and describe its expiry. The caller's credential
 * travels in the request body to the bridge and reaches the CLI through its
 * environment — never argv, never a URL.
 */
export async function requestAuthToken(
  credential: string,
  ctx: BridgeCallContext
): Promise<AuthCredential> {
  if (!credential)
    throw new VcsError('vcs_auth needs the caller bearer token', 401);
  const remoteUrl = envConfigs.vcs_url;
  if (!remoteUrl)
    throw new VcsError('vcs_auth is not configured: set VCS_URL', 503);

  const result = await callBridge<AuthCredential>(
    'auth.token',
    {
      remoteUrl,
      tokenType: envConfigs.vcs_token_type || 'lore',
      credential,
    },
    ctx
  );
  if (!result?.token)
    throw new VcsError('the VCS returned no identity token', 502);
  return result;
}
