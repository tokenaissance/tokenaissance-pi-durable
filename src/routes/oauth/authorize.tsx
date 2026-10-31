import {
  queryOptions,
  useMutation,
  useSuspenseQuery,
} from '@tanstack/react-query';
import { createFileRoute, redirect } from '@tanstack/react-router';

import { envConfigs } from '@/config';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from '@/components/ui/card';
import { FieldGroup } from '@/components/ui/field';

import {
  getAuthorizeContext,
  getOAuthSession,
  signInHref,
  submitAuthorizeDecision,
} from './-functions';
import {
  authorizeSearchSchema,
  OAUTH_SCOPE_LABELS,
  type AuthorizeContextInput,
  type AuthorizeSearch,
} from './-schemas';

/**
 * Host the user returns to. The redirect_uri is validated against the client's
 * registered URIs on the server, so this is informational only.
 */
function redirectHost(redirectUri: string): string | null {
  try {
    const url = new URL(redirectUri);
    return url.host || url.protocol.replace(/:$/, '');
  } catch {
    return null;
  }
}

/** The fields every request to the consent page and its mutations carries. */
function authorizeParams(search: AuthorizeSearch): AuthorizeContextInput {
  return {
    client_id: search.client_id ?? '',
    redirect_uri: search.redirect_uri ?? '',
    response_type: search.response_type ?? 'code',
    scope: search.scope ?? '',
    state: search.state ?? '',
    code_challenge: search.code_challenge ?? '',
    code_challenge_method: search.code_challenge_method ?? 'S256',
  };
}

/**
 * Client metadata for one authorize request. The request parameters are part
 * of the key: a different redirect_uri/scope/PKCE challenge is a different
 * consent decision and must never reuse another request's cached view.
 */
const authorizeContextQuery = (params: AuthorizeContextInput) =>
  queryOptions({
    queryKey: [
      'oauth',
      'authorize',
      params.client_id,
      {
        redirectUri: params.redirect_uri,
        responseType: params.response_type,
        scope: params.scope,
        state: params.state,
        codeChallenge: params.code_challenge,
        codeChallengeMethod: params.code_challenge_method,
      },
    ],
    queryFn: () => getAuthorizeContext({ data: params }),
    staleTime: 30_000,
  });

export const Route = createFileRoute('/oauth/authorize')({
  validateSearch: authorizeSearchSchema,
  beforeLoad: async ({ location }) => {
    const session = await getOAuthSession();
    if (!session) {
      // Full URL, so sign-in can send the user straight back into this consent.
      throw redirect({ href: signInHref(location.href), statusCode: 302 });
    }
    return { session };
  },
  loaderDeps: ({ search }) => authorizeParams(search),
  loader: async ({ deps, context: { queryClient } }) => {
    const view = await queryClient.ensureQueryData(authorizeContextQuery(deps));
    // Validation failures that belong to a trusted redirect_uri answer the
    // client with an RFC 6749 error instead of a page it cannot see.
    if (view.status === 'redirect') {
      throw redirect({ href: view.url, statusCode: 302 });
    }
  },
  head: () => ({
    meta: [
      { title: 'Authorize application' },
      { name: 'robots', content: 'noindex' },
    ],
  }),
  component: AuthorizePage,
});

function AuthorizePage() {
  const { session } = Route.useRouteContext();
  const params = authorizeParams(Route.useSearch());
  const { data: view } = useSuspenseQuery(authorizeContextQuery(params));

  const mutation = useMutation({
    mutationFn: (decision: 'approve' | 'deny') =>
      submitAuthorizeDecision({ data: { ...params, decision } }),
    onSuccess: (result) => {
      if (result.status === 'redirect') {
        window.location.assign(result.url);
        return;
      }
      if (result.status === 'unauthenticated') {
        window.location.assign(signInHref(window.location.href));
      }
    },
  });

  const returnHost = redirectHost(params.redirect_uri);
  const errorMessage =
    mutation.data?.status === 'error'
      ? mutation.data.message
      : mutation.error instanceof Error
        ? mutation.error.message
        : null;

  return (
    <div className="bg-background flex min-h-svh flex-col items-center justify-center gap-6 p-6 md:p-10">
      <div className="flex w-full max-w-md flex-col gap-6">
        <span className="text-foreground self-center font-serif text-lg">
          {envConfigs.app_name}
        </span>
        {view.status === 'invalid' ? (
          <Card>
            <CardHeader>
              <h1
                data-slot="card-title"
                className="text-xl leading-snug font-medium text-balance break-words"
              >
                Request could not be authorized
              </h1>
              <CardDescription className="text-sm leading-relaxed break-words">
                {view.message}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <p className="text-muted-foreground text-sm">
                Nothing was shared. You can close this window and try again.
              </p>
            </CardContent>
          </Card>
        ) : view.status === 'redirect' ? (
          <Card>
            <CardHeader>
              <h1
                data-slot="card-title"
                className="text-xl leading-snug font-medium text-balance break-words"
              >
                Returning to the application
              </h1>
              <CardDescription className="text-sm leading-relaxed break-words">
                The request could not be completed; the application was told
                why.
              </CardDescription>
            </CardHeader>
          </Card>
        ) : (
          <Card aria-busy={mutation.isPending}>
            <CardHeader>
              <h1
                data-slot="card-title"
                className="text-xl leading-snug font-medium text-balance break-words"
              >
                Authorize {view.client.name}
              </h1>
              <CardDescription className="text-sm leading-relaxed break-words">
                {view.client.name} is requesting access to your{' '}
                {envConfigs.app_name} account.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <FieldGroup>
                <div className="flex flex-col gap-2">
                  <p id="requested-access" className="text-sm font-medium">
                    Requested access
                  </p>
                  <ul aria-labelledby="requested-access" className="divide-y">
                    {view.scopes.map((scope) => (
                      <li
                        key={scope}
                        className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2.5"
                      >
                        <span className="text-sm">
                          {OAUTH_SCOPE_LABELS[scope] ??
                            'Scope requested by the application'}
                        </span>
                        <code className="text-muted-foreground text-xs">
                          {scope}
                        </code>
                      </li>
                    ))}
                  </ul>
                </div>

                {errorMessage && (
                  <div
                    role="alert"
                    className="bg-destructive/10 text-destructive rounded-lg p-3 text-sm"
                  >
                    {errorMessage}
                  </div>
                )}

                {returnHost && (
                  <p className="text-muted-foreground text-sm">
                    You will return to{' '}
                    <span className="text-foreground font-medium">
                      {returnHost}
                    </span>
                    .
                  </p>
                )}

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <Button
                    type="button"
                    className="w-full"
                    disabled={mutation.isPending}
                    onClick={() => mutation.mutate('approve')}
                  >
                    {mutation.isPending && mutation.variables === 'approve'
                      ? 'Approving…'
                      : 'Approve'}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="w-full"
                    disabled={mutation.isPending}
                    onClick={() => mutation.mutate('deny')}
                  >
                    {mutation.isPending && mutation.variables === 'deny'
                      ? 'Denying…'
                      : 'Deny'}
                  </Button>
                </div>

                <p className="text-muted-foreground text-center text-sm">
                  Signed in as{' '}
                  <span className="break-all">{session.email}</span>
                </p>
              </FieldGroup>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
