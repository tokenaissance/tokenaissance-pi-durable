import type { OAuthDeps } from './ports';
import { createRepositories } from './repository';
import { createSecrets } from './secrets';
import { oauthSigner } from './signing';

/** Per-request dependency graph: repositories + crypto + clock. */
export function oauthDeps(): OAuthDeps {
  return {
    repos: createRepositories(),
    signer: oauthSigner,
    clock: { now: () => Math.floor(Date.now() / 1000) },
    secrets: createSecrets(),
  };
}
