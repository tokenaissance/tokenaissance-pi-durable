import { useState } from 'react';
import {
  queryOptions,
  useMutation,
  useQueryClient,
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
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';

import {
  getDeviceRequest,
  getOAuthSession,
  signInHref,
  submitDeviceDecision,
} from './-functions';
import { deviceSearchSchema, OAUTH_SCOPE_LABELS } from './-schemas';

const normalizeCode = (value: string) => value.trim().toUpperCase();

/** Status of the prefilled device code, so consent shows who is asking. */
const deviceRequestQuery = (userCode: string) =>
  queryOptions({
    queryKey: ['oauth', 'device', userCode],
    queryFn: () => getDeviceRequest({ data: { user_code: userCode } }),
    staleTime: 10_000,
  });

export const Route = createFileRoute('/oauth/device')({
  validateSearch: deviceSearchSchema,
  beforeLoad: async ({ location }) => {
    const session = await getOAuthSession();
    if (!session) {
      throw redirect({ href: signInHref(location.href), statusCode: 302 });
    }
    return { session };
  },
  loaderDeps: ({ search }) => ({
    userCode: normalizeCode(search.user_code ?? ''),
  }),
  loader: async ({ deps, context: { queryClient } }) => {
    await queryClient.ensureQueryData(deviceRequestQuery(deps.userCode));
  },
  head: () => ({
    meta: [
      { title: 'Approve a device' },
      { name: 'robots', content: 'noindex' },
    ],
  }),
  component: DevicePage,
});

function DevicePage() {
  const { session } = Route.useRouteContext();
  const prefilled = normalizeCode(Route.useSearch().user_code ?? '');
  const { data: lookup } = useSuspenseQuery(deviceRequestQuery(prefilled));
  const queryClient = useQueryClient();
  const [code, setCode] = useState(prefilled);
  const [inputError, setInputError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: (input: { userCode: string; decision: 'approve' | 'deny' }) =>
      submitDeviceDecision({
        data: { user_code: input.userCode, decision: input.decision },
      }),
    onSuccess: (result) => {
      if (result.status === 'unauthenticated') {
        window.location.assign(signInHref(window.location.href));
        return;
      }
      if (result.status === 'approved' || result.status === 'denied') {
        void queryClient.invalidateQueries({ queryKey: ['oauth', 'device'] });
      }
    },
  });

  const typed = normalizeCode(code);
  // Only trust the lookup for the code it was loaded for: once the user edits
  // the field, the displayed client belongs to a different code.
  const showLookup = prefilled !== '' && prefilled === typed;
  const pendingDecision = mutation.isPending
    ? mutation.variables?.decision
    : null;
  const serverError =
    mutation.data?.status === 'error' ? mutation.data.message : null;
  const mutationError =
    mutation.error instanceof Error ? mutation.error.message : null;
  const errorMessage = inputError ?? serverError ?? mutationError;
  const outcome =
    mutation.data?.status === 'approved'
      ? 'approved'
      : mutation.data?.status === 'denied'
        ? 'denied'
        : null;

  const decide = (decision: 'approve' | 'deny') => {
    if (!typed) {
      setInputError('Enter the code shown by your agent.');
      return;
    }
    setInputError(null);
    mutation.mutate({ userCode: typed, decision });
  };

  return (
    <div className="bg-background flex min-h-svh flex-col items-center justify-center gap-6 p-6 md:p-10">
      <div className="flex w-full max-w-md flex-col gap-6">
        <span className="text-foreground self-center font-serif text-lg">
          {envConfigs.app_name}
        </span>
        {outcome ? (
          <Card role="status" aria-live="polite">
            <CardHeader>
              <h1
                data-slot="card-title"
                className="text-xl leading-snug font-medium text-balance break-words"
              >
                {outcome === 'approved' ? 'Device approved' : 'Device denied'}
              </h1>
              <CardDescription className="text-sm leading-relaxed break-words">
                {outcome === 'approved'
                  ? 'You can return to your agent. It will continue on its own.'
                  : 'The application was not authorized. You can close this window.'}
              </CardDescription>
            </CardHeader>
          </Card>
        ) : (
          <Card>
            <CardHeader>
              <h1
                data-slot="card-title"
                className="text-xl leading-snug font-medium text-balance break-words"
              >
                Approve a device
              </h1>
              <CardDescription className="text-sm leading-relaxed break-words">
                An application is asking to act on your behalf. Enter the code
                it shows to continue.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                aria-busy={mutation.isPending}
                onSubmit={(event) => {
                  event.preventDefault();
                  decide('approve');
                }}
              >
                <FieldGroup>
                  {showLookup && lookup.status === 'pending' && (
                    <div className="border-primary/40 flex flex-col gap-2 border-l-2 pl-3">
                      <p className="text-sm font-medium break-words">
                        {lookup.clientName} is requesting access
                      </p>
                      <ul className="flex flex-col gap-1">
                        {lookup.scopes.map((scope) => (
                          <li key={scope} className="text-sm">
                            {OAUTH_SCOPE_LABELS[scope] ?? scope}{' '}
                            <code className="text-muted-foreground text-xs">
                              {scope}
                            </code>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {showLookup && lookup.status === 'invalid' && (
                    <p className="text-destructive text-sm">
                      This code is not valid. Check the code shown by your
                      agent.
                    </p>
                  )}
                  {showLookup && lookup.status === 'expired' && (
                    <p className="text-destructive text-sm">
                      This code has expired. Ask your agent for a new one.
                    </p>
                  )}
                  {showLookup && lookup.status === 'used' && (
                    <p className="text-muted-foreground text-sm">
                      This code has already been used.
                    </p>
                  )}
                  {showLookup && lookup.status === 'approved' && (
                    <p className="text-muted-foreground text-sm">
                      This code has already been approved.
                    </p>
                  )}
                  {showLookup && lookup.status === 'denied' && (
                    <p className="text-muted-foreground text-sm">
                      This code was denied.
                    </p>
                  )}

                  <Field>
                    <FieldLabel htmlFor="user-code">
                      Code shown by your agent
                    </FieldLabel>
                    <Input
                      id="user-code"
                      autoFocus={!prefilled}
                      aria-describedby={
                        errorMessage
                          ? 'user-code-help device-error'
                          : 'user-code-help'
                      }
                      name="user_code"
                      value={code}
                      onChange={(event) => {
                        setInputError(null);
                        setCode(event.target.value.toUpperCase());
                      }}
                      autoComplete="one-time-code"
                      autoCapitalize="characters"
                      autoCorrect="off"
                      spellCheck={false}
                      inputMode="text"
                      maxLength={16}
                      placeholder="ABCD2345"
                      required
                      aria-invalid={errorMessage ? true : undefined}
                      className="text-center font-mono tracking-widest uppercase"
                    />
                    <FieldDescription id="user-code-help">
                      Ask the application to show its code if you do not see
                      one.
                    </FieldDescription>
                  </Field>

                  {errorMessage && (
                    <div
                      id="device-error"
                      role="alert"
                      className="bg-destructive/10 text-destructive rounded-lg p-3 text-sm"
                    >
                      {errorMessage}
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <Button
                      type="submit"
                      className="w-full"
                      disabled={mutation.isPending}
                    >
                      {pendingDecision === 'approve' ? 'Approving…' : 'Approve'}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="w-full"
                      disabled={mutation.isPending}
                      onClick={() => decide('deny')}
                    >
                      {pendingDecision === 'deny' ? 'Denying…' : 'Deny'}
                    </Button>
                  </div>

                  <p className="text-muted-foreground text-center text-sm">
                    Signed in as {session.email}
                  </p>
                </FieldGroup>
              </form>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
