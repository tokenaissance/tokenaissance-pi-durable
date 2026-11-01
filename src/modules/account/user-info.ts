/**
 * The current user's `/api/user/info` payload.
 *
 * This is the one reader for that endpoint: the invite gate, the user menu and
 * the profile form all observe the same query. A second `queryFn` under this
 * key would win the moment its consumer mounted, and a narrower shape would
 * drop `needsInvite` from the cache — turning the invite gate off for the
 * session. Consumers derive their own view with `select` instead.
 */
import { queryOptions } from '@tanstack/react-query';

import { apiGet } from '@/lib/api-client';

export type UserPlan = 'none' | 'trial' | 'expired' | 'member';

export interface UserInfo {
  id: string;
  name: string;
  email: string;
  image: string | null;
  plan: UserPlan;
  trialEndsAt: string | null;
  authorized: boolean;
  needsInvite: boolean;
}

/** The fields the profile form edits; the rest of the payload is not its view. */
export interface UserProfile {
  name: string;
  email: string;
  image: string;
}

/**
 * One key per resource, hierarchical like `agentKeys`, so a broader
 * invalidation can be added later without renaming anything.
 */
export const userInfoKeys = {
  all: ['user'] as const,
  info: () => [...userInfoKeys.all, 'info'] as const,
};

/** Hoisted so every derived view shares the exact same reader. */
async function fetchUserInfo(): Promise<UserInfo> {
  return apiGet<UserInfo>('/api/user/info');
}

export const userInfoQueryOptions = () =>
  queryOptions({
    queryKey: userInfoKeys.info(),
    queryFn: fetchUserInfo,
    // Membership is read by the layout on every guarded page; a minute of
    // freshness keeps that from becoming a request per navigation.
    staleTime: 60_000,
  });

/** The profile form's narrow view of the same cache entry. */
export function selectUserProfile(info: UserInfo): UserProfile {
  return {
    name: info.name || '',
    email: info.email || '',
    image: info.image || '',
  };
}

/** The invite gate's one field, read without inventing a second shape. */
export function selectNeedsInvite(info: UserInfo): boolean {
  return info.needsInvite === true;
}
