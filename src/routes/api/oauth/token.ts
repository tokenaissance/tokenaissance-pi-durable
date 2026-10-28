import { createFileRoute } from '@tanstack/react-router';
import { handleOAuthToken } from '@/server/oauth/http';

export const Route = createFileRoute('/api/oauth/token')({
  server: {
    handlers: {
      POST: ({ request }) => handleOAuthToken(request),
      GET: () =>
        new Response(null, { status: 405, headers: { Allow: 'POST' } }),
    },
  },
});
