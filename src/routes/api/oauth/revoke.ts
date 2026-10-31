import { createFileRoute } from '@tanstack/react-router';
import { handleRevoke } from '@/server/oauth/http';

export const Route = createFileRoute('/api/oauth/revoke')({
  server: {
    handlers: {
      POST: ({ request }) => handleRevoke(request),
      GET: () =>
        new Response(null, { status: 405, headers: { Allow: 'POST' } }),
    },
  },
});
