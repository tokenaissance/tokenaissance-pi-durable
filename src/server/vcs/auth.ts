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
 *
 * Note what is *not* here: the VCS address. The bridge sits beside the VCS and
 * keeps that in its own environment, so this Worker never needs to know where
 * the backend lives — only where the bridge is.
 */
export async function requestAuthToken(
  credential: string,
  ctx: BridgeCallContext
): Promise<AuthCredential> {
  if (!credential)
    throw new VcsError('vcs_auth needs the caller bearer token', 401);
  const result = await callBridge<AuthCredential>(
    'auth.token',
    { credential },
    ctx
  );
  if (!result?.token)
    throw new VcsError('the VCS returned no identity token', 502);
  return result;
}
