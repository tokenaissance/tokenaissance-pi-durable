import { useCallback, useState } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import { Square } from 'lucide-react';

import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages.js';
import { useAbortSession, useSubmitPrompt } from '@/hooks/use-agent-mutations';
import { useAgentView } from '@/hooks/use-agent-session';
import { useAgentStream } from '@/hooks/use-agent-stream';
import { useTypewriter } from '@/hooks/use-typewriter';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';

function AgentSessionPage() {
  const { id } = Route.useParams();
  const view = useAgentView(id);
  // Smoothed: a provider that delivers whole messages still reads as typing.
  const live = useTypewriter(view.live);
  const submit = useSubmitPrompt();
  const abort = useAbortSession();
  const [text, setText] = useState('');
  const [limitHit, setLimitHit] = useState(false);

  // The stream is the only writer of the transcript after mount.
  useAgentStream({
    sessionId: id,
    onLimitReached: useCallback(() => setLimitHit(true), []),
  });

  const send = () => {
    const prompt = text.trim();
    if (!prompt) return;
    submit.mutate({ sessionId: id, text: prompt });
    setText('');
  };

  return (
    <div className="flex h-[calc(100vh-12rem)] flex-col gap-4">
      {limitHit && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {m['settings.agent.limit']()}
        </p>
      )}

      <Card className="flex-1 overflow-y-auto">
        <CardContent className="space-y-4 py-6">
          {view.entries.length === 0 && !view.live ? (
            <p className="text-muted-foreground text-center text-sm">
              {m['settings.agent.placeholder']()}
            </p>
          ) : null}

          {view.entries.map((entry, index) => {
            if (entry.kind === 'assistant' && entry.error) {
              return (
                <div
                  key={`err-${index}`}
                  className="max-w-[80%] rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800"
                >
                  {entry.error}
                </div>
              );
            }
            if (entry.kind === 'user' || entry.kind === 'assistant') {
              const isUser = entry.kind === 'user';
              return (
                <div
                  key={`${entry.kind}-${index}`}
                  className={cn(
                    'max-w-[80%] rounded-lg px-3 py-2 text-sm whitespace-pre-wrap',
                    isUser
                      ? 'bg-primary text-primary-foreground ml-auto'
                      : 'bg-muted'
                  )}
                >
                  {entry.text}
                </div>
              );
            }
            if (entry.kind === 'tool-result') {
              return (
                <pre
                  key={`tool-${index}`}
                  className="bg-muted/60 overflow-x-auto rounded-md p-3 text-xs"
                >
                  {entry.result}
                </pre>
              );
            }
            return null;
          })}

          {view.live && (
            <div className="bg-muted max-w-[80%] rounded-lg px-3 py-2 text-sm whitespace-pre-wrap">
              {view.live}
            </div>
          )}
        </CardContent>
      </Card>

      <div className="flex items-end gap-2">
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              send();
            }
          }}
          rows={2}
          placeholder={m['settings.agent.placeholder']()}
          className="flex-1 resize-none rounded-md border px-3 py-2 text-sm"
        />
        <button
          type="button"
          className={buttonVariants()}
          disabled={submit.isPending || !text.trim()}
          onClick={send}
        >
          {m['settings.agent.send']()}
        </button>
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          onClick={() => abort.mutate({ sessionId: id })}
        >
          <Square className="mr-2 size-4" />
          {m['settings.agent.stop']()}
        </button>
      </div>
    </div>
  );
}

export const Route = createFileRoute('/settings/agent/$id')({
  component: AgentSessionPage,
});
