import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { Bot, Plus } from 'lucide-react';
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
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';

function AgentListPage() {
  const sessions = useAgentSessions();
  const create = useCreateAgentSession();
  const remove = useDeleteAgentSession();
  const { confirm, dialog } = useConfirm();
  const navigate = useNavigate();

  return (
    <div className="space-y-6">
      {dialog}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">
            {m['settings.agent.title']()}
          </h1>
          <p className="text-muted-foreground text-sm">
            {m['settings.agent.subtitle']()}
          </p>
        </div>
        <button
          type="button"
          className={cn(buttonVariants(), 'min-h-11 sm:min-h-0')}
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
        <div className="grid gap-3">
          {sessions.data.map((session) => (
            <Card key={session.id}>
              <CardHeader className="flex-row items-center justify-between gap-4 space-y-0">
                <div>
                  <CardTitle className="text-base">
                    {session.messageCount === 0
                      ? m['settings.agent.untitled']()
                      : session.title}
                  </CardTitle>
                  <CardDescription>
                    {session.messageCount} {m['settings.agent.messages']()}
                    {session.usage
                      ? ` · ${session.usage.totalTokens.toLocaleString()} tokens · $${session.usage.costUsd?.toFixed(4) ?? '0'}`
                      : ''}
                  </CardDescription>
                </div>
                <div className="flex items-center gap-2">
                  <Link
                    href={`/agent/${session.id}`}
                    className={cn(
                      buttonVariants({ variant: 'outline', size: 'sm' }),
                      'min-h-11 sm:min-h-0'
                    )}
                  >
                    {m['settings.agent.open']()}
                  </Link>
                  <button
                    type="button"
                    aria-label={`${m['settings.agent.delete']()}: ${session.title}`}
                    className={cn(
                      buttonVariants({ variant: 'ghost', size: 'sm' }),
                      'min-h-11 sm:min-h-0'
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
                          onSuccess: () =>
                            toast.success(m['settings.agent.deleted']()),
                          onError: (error) => toast.error(error.message),
                        }
                      );
                    }}
                  >
                    {m['settings.agent.delete']()}
                  </button>
                </div>
              </CardHeader>
            </Card>
          ))}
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
