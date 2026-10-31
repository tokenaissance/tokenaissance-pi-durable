/**
 * POST /api/agent/egress — the only way model-written code reaches the network.
 *
 * Layer: Interface Adapters. Thin on purpose: the policy, the timeout, the
 * cap and the redirect handling live in `core/agent-runtime/egress-proxy.ts`,
 * which is also what the tests drive without a router.
 *
 * POST rather than GET: the target URL, its method, its headers and its body
 * all have to cross this boundary, and a body in a query string is a
 * combination of encoding bugs and log leakage. The endpoint is internal — the
 * caller is the `EGRESS` service binding or a trusted in-Worker call — so
 * cacheability buys nothing either.
 */
import { createFileRoute } from '@tanstack/react-router';

import { handleEgressProxy } from '@/core/agent-runtime/egress-proxy';

function POST({ request }: { request: Request }) {
  return handleEgressProxy(request, {
    secret: process.env.AGENT_EGRESS_SECRET,
  });
}

export const Route = createFileRoute('/api/agent/egress')({
  server: { handlers: { POST } },
});
