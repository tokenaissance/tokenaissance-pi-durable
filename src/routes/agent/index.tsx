import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { Bot, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { Link } from '@/core/i18n/navigation';
import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages.js';
import {
  useCreateAgentSession,
  useDeleteAgentSession,
} from '@/hooks/use-agent-mutations';
import { useAgentSessions } from '@/hooks/use-agent-sessions';
import { useConfirm } from '@/hooks/use-confirm';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';

/**
 * "2 hours ago" in the reader's own language.
 *
 * Rendered on the client only (the list is already client-rendered after the
 * query resolves), so the server's locale and clock never leak into the markup.
 */
function relativeTime(iso: string): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return '';
  // A session whose creation record is missing reports the epoch. Saying "58
  // years ago" is worse than saying nothing, so unknown time renders as empty.
  if (then.getTime() < Date.UTC(2001, 0, 1)) return '';
  const seconds = Math.round((then.getTime() - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat(undefined, {
    numeric: 'auto',
    style: 'short',
  });
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['second', 60],
    ['minute', 60],
    ['hour', 24],
    ['day', 30],
    ['month', 12],
    ['year', Infinity],
  ];
  let value = seconds;
  for (const [unit, span] of units) {
    if (Math.abs(value) < span) return formatter.format(value, unit);
    value = Math.round(value / span);
  }
  return '';
}

function AgentListPage() {
  const sessions = useAgentSessions();
  const create = useCreateAgentSession();
  const remove = useDeleteAgentSession();
  const { confirm, dialog } = useConfirm();
  const navigate = useNavigate();

  return (
    <div className="space-y-6 p-4 md:p-6">
      {dialog}
      {/* On a phone the heading and the button both want the full width, so they
          stack instead of fighting over one line. */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold sm:text-2xl">
            {m['settings.agent.title']()}
          </h1>
          <p className="text-muted-foreground text-sm">
            {m['settings.agent.subtitle']()}
          </p>
        </div>
        <button
          type="button"
          className={cn(
            buttonVariants(),
            'min-h-11 self-start sm:min-h-0 sm:self-auto'
          )}
          disabled={create.isPending}
          onClick={() =>
            create.mutate(undefined, {
              // Land in the new conversation: the list would otherwise sort an
              // empty session last and leave the click looking like nothing
              // happened.
              onSuccess: (created) =>
                navigate({
                  to: '/agent/$id',
                  params: { id: created.id },
                }),
            })
          }
        >
          <Plus className="mr-2 size-4" />
          {m['settings.agent.new']()}
        </button>
      </div>

      {sessions.data?.length ? (
        <div className="divide-border divide-y overflow-hidden rounded-lg border">
          {[...sessions.data]
            .sort((a, b) => {
              const empty = (s: { messageCount: number }) =>
                s.messageCount === 0 ? 1 : 0;
              if (empty(a) !== empty(b)) return empty(a) - empty(b);
              return Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || 0;
            })
            .map((session) => {
              const untitled = session.messageCount === 0;
              return (
                <div
                  key={session.id}
                  className="group hover:bg-muted/40 relative transition-colors"
                >
                  {/* The row is the link: an "Open" button beside every title makes
                    the obvious gesture do nothing. */}
                  <Link
                    href={`/agent/${session.id}`}
                    className="focus-visible:ring-ring/50 flex flex-col gap-1 rounded-none py-3 ps-4 pe-14 outline-none focus-visible:ring-3"
                  >
                    <span
                      className={cn(
                        'truncate text-sm font-medium',
                        untitled && 'text-muted-foreground font-normal italic'
                      )}
                    >
                      {untitled
                        ? m['settings.agent.untitled']()
                        : session.title}
                    </span>
                    <span className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
                      {relativeTime(session.updatedAt) ? (
                        <>
                          <span>{relativeTime(session.updatedAt)}</span>
                          {untitled ? null : <span aria-hidden>·</span>}
                        </>
                      ) : null}
                      {untitled ? null : (
                        <>
                          <span>
                            {session.messageCount}{' '}
                            {m['settings.agent.messages']()}
                          </span>
                          {session.usage ? (
                            <>
                              <span aria-hidden>·</span>
                              <span className="tabular-nums">
                                {session.usage.totalTokens.toLocaleString()}{' '}
                                tokens
                                {session.usage.costUsd
                                  ? ` · $${session.usage.costUsd.toFixed(4)}`
                                  : ''}
                              </span>
                            </>
                          ) : null}
                        </>
                      )}
                    </span>
                  </Link>
                  <button
                    type="button"
                    aria-label={`${m['settings.agent.delete']()}: ${session.title}`}
                    title={m['settings.agent.delete']()}
                    className={cn(
                      buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
                      'text-muted-foreground hover:text-destructive absolute end-2 top-1/2 min-h-11 min-w-11 -translate-y-1/2 opacity-100 sm:min-h-0 sm:min-w-0 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100'
                    )}
                    disabled={remove.isPending}
                    onClick={async () => {
                      const ok = await confirm({
                        title: m['settings.agent.delete'](),
                        description: m['settings.agent.delete_hint'](),
                        destructive: true,
                      });
                      if (!ok) return;
                      remove.mutate(
                        { sessionId: session.id },
                        {
                          onSuccess: (result) =>
                            toast[
                              result?.workspaceRemoved === false
                                ? 'warning'
                                : 'success'
                            ](
                              result?.workspaceRemoved === false
                                ? m['settings.agent.deleted_no_files']()
                                : m['settings.agent.deleted']()
                            ),
                          onError: (error) => toast.error(error.message),
                        }
                      );
                    }}
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
              );
            })}
        </div>
      ) : (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
            <Bot className="text-muted-foreground size-8" aria-hidden />
            <div className="space-y-1">
              <p className="text-sm font-medium">
                {m['settings.agent.empty']()}
              </p>
              <p className="text-muted-foreground max-w-sm text-sm">
                {m['settings.agent.empty_hint']()}
              </p>
            </div>
            <button
              type="button"
              className={cn(buttonVariants(), 'min-h-11 sm:min-h-0')}
              disabled={create.isPending}
              onClick={() =>
                create.mutate(undefined, {
                  onSuccess: (created) =>
                    navigate({ to: '/agent/$id', params: { id: created.id } }),
                })
              }
            >
              <Plus className="mr-2 size-4" />
              {m['settings.agent.new']()}
            </button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

export const Route = createFileRoute('/agent/')({
  component: AgentListPage,
});
