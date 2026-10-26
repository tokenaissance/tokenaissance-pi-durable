import { createFileRoute } from '@tanstack/react-router';

import { AppShell } from '@/components/app-shell';

/**
 * The agent's own surface.
 *
 * It renders the same shell as settings (same sidebar, user menu, support widget)
 * but lives at `/agent`: a conversation is a place to work, not a preference, and
 * nesting it under `/settings` mis-shelved it in the nav and in the URL.
 */
export const Route = createFileRoute('/agent')({
  component: AppShell,
});
