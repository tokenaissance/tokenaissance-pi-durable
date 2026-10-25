import { createRouter } from '@tanstack/react-router';
import { setupRouterSsrQueryIntegration } from '@tanstack/react-router-ssr-query';

import { getQueryClient } from '@/lib/query-client';
import { deLocalizeUrl, localizeUrl } from '@/paraglide/runtime.js';

import { routeTree } from './routeTree.gen';

export function getRouter() {
  // One client per request on the server, a singleton in the browser: loaders
  // warm it during SSR and the client hydrates from the same dehydrated state.
  const queryClient = getQueryClient();

  const router = createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
    // Preloading is a cache warm-up, not a second cache: let Query's staleTime
    // decide freshness instead of the router also holding data for 30s.
    defaultPreloadStaleTime: 0,
    scrollRestoration: true,
    // Paraglide owns locale prefixes: incoming URLs are de-localized before
    // matching (routes are locale-free), outgoing hrefs get re-localized.
    rewrite: {
      input: ({ url }) => deLocalizeUrl(url),
      output: ({ url }) => localizeUrl(url),
    },
  });

  // Dehydrates the client on the server and hydrates it on the way in, so a
  // loader's ensureQueryData survives navigation without a second fetch.
  setupRouterSsrQueryIntegration({ router, queryClient });

  return router;
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
