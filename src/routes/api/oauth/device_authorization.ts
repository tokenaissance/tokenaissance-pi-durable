import { createFileRoute } from '@tanstack/react-router';
import { handleDeviceAuthorization } from '@/server/oauth/http';

export const Route = createFileRoute('/api/oauth/device_authorization')({
  server: {
    handlers: {
      POST: ({ request }) => handleDeviceAuthorization(request),
      GET: () =>
        new Response(null, { status: 405, headers: { Allow: 'POST' } }),
    },
  },
});
