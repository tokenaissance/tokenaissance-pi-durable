import { createFileRoute } from '@tanstack/react-router';

import { m } from '@/paraglide/messages.js';
import { useUserProfile } from '@/hooks/use-user-info';

import { DangerZone, SettingsForm } from './-settings-form';

function SettingsPage() {
  // A `select` over the shared /api/user/info payload, not a second queryFn:
  // this form's narrow shape must not replace the cache (which would drop
  // `needsInvite` and turn the invite gate off for the session).
  const { data: user } = useUserProfile();

  if (!user) {
    return (
      <div className="text-muted-foreground p-6">
        {m['settings.profile.loading']()}
      </div>
    );
  }

  return (
    <div className="space-y-6 p-4 md:p-6">
      <SettingsForm name={user.name} email={user.email} image={user.image} />
      <DangerZone />
    </div>
  );
}

export const Route = createFileRoute('/settings/profile')({
  component: SettingsPage,
});
