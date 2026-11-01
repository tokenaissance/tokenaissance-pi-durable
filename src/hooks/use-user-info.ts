// Client views over the one `/api/user/info` query. Each consumer narrows the
// payload with `select`; none registers a `queryFn` of its own, or the last
// mount would replace the cached shape (and lose `needsInvite`).
import { useQuery } from '@tanstack/react-query';

import {
  selectNeedsInvite,
  selectUserProfile,
  userInfoQueryOptions,
  type UserProfile,
} from '@/modules/account/user-info';

/** The profile form's fields, derived from the shared payload. */
export const userProfileQueryOptions = () => ({
  ...userInfoQueryOptions(),
  select: selectUserProfile,
});

/** The invite gate's boolean, derived from the shared payload. */
export const needsInviteQueryOptions = (enabled = true) => ({
  ...userInfoQueryOptions(),
  select: selectNeedsInvite,
  enabled,
});

export function useUserProfile() {
  return useQuery(userProfileQueryOptions());
}

export function useNeedsInvite(enabled = true) {
  return useQuery(needsInviteQueryOptions(enabled));
}

export type { UserProfile };
