import type { ReactNode } from 'react';
import { Navigate } from '@tanstack/react-router';

import { m } from '@/paraglide/messages.js';
import {
  useUserFeatures,
  type UserFeatureKey,
} from '@/hooks/use-user-features';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * Renders a user-center page only while an admin has it switched on;
 * otherwise sends the user to the overview. Redirect rather than a notice,
 * because payment flows land on these pages (success → payments, cancel →
 * billing).
 */
export function FeatureGate({
  feature,
  children,
}: {
  feature: UserFeatureKey;
  children: ReactNode;
}) {
  const features = useUserFeatures();
  // Loading is still a page: keep the h1 and announce the wait instead of
  // rendering a blank document (and a missing heading) for a few frames.
  if (!features.loaded)
    return (
      <div className="space-y-6 p-4 md:p-6" role="status" aria-live="polite">
        <h1 className="sr-only">{m['common.table.loading']()}</h1>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  if (!features[feature]) return <Navigate to="/settings" replace />;
  return children;
}
