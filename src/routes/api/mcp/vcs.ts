import { createFileRoute } from '@tanstack/react-router';
import { handleVcsMcp } from '@/server/vcs/mcp';

export const Route = createFileRoute('/api/mcp/vcs')({
  server: {
    handlers: {
      POST: ({ request }) => handleVcsMcp(request),
      GET: () =>
        new Response(null, { status: 405, headers: { Allow: 'POST' } }),
      DELETE: () =>
        new Response(null, { status: 405, headers: { Allow: 'POST' } }),
    },
  },
});
