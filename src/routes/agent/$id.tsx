import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import { ArrowLeft, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';

import { Link } from '@/core/i18n/navigation';
import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages.js';
import { useAbortSession, useSubmitPrompt } from '@/hooks/use-agent-mutations';
import { useAgentView } from '@/hooks/use-agent-session';
import { useAgentStream } from '@/hooks/use-agent-stream';
import { useTypewriter } from '@/hooks/use-typewriter';
import { AgentMarkdown } from '@/components/agent/markdown';
import { PromptInput } from '@/components/agent/prompt-input';
import { Reasoning } from '@/components/agent/reasoning';
import { ToolTrace } from '@/components/agent/tool-trace';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { buttonVariants } from '@/components/ui/button';
import { Message, MessageContent } from '@/components/ui/message';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller';

function AgentSessionPage() {
  const { id } = Route.useParams();
  const view = useAgentView(id);
  const submit = useSubmitPrompt();
  const abort = useAbortSession();
  const [text, setText] = useState('');
  const [limitHit, setLimitHit] = useState(false);
  const [needsCredits, setNeedsCredits] = useState(false);

  // 1. The stream is the only writer of the transcript after mount.
  useAgentStream({
    sessionId: id,
    onLimitReached: useCallback(() => setLimitHit(true), []),
  });

  const running = view.running || Boolean(view.live) || submit.isPending;

  // 2. A rejected submit (quota, auth, a dead object) must say so: without this
  //    the composer clears the text and nothing appears to happen.
  useEffect(() => {
    if (!submit.error) return;
    const reason = (submit.error as { data?: { reason?: string } }).data
      ?.reason;
    if (reason === 'insufficient_credits') {
      // A toast that says "purchase credits" without a route is a dead end.
      setNeedsCredits(true);
      return;
    }
    toast.error(submit.error.message);
  }, [submit.error]);
  useEffect(() => {
    if (abort.error) toast.error(abort.error.message);
  }, [abort.error]);

  // 3. Tool calls render where the model made them, not where the result lands.
  //    An assistant entry carries its `toolCalls` the moment it commits, and the
  //    result arrives later with the same id — so the card can show "running…"
  //    between `tool_execution_start` and `tool_execution_end` instead of
  //    appearing only once the work is done.
  const resultsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of view.entries) {
      if (entry.kind === 'tool-result') map.set(entry.toolCallId, entry.result);
    }
    return map;
  }, [view.entries]);

  // 4. A whole-message provider commits the answer in one batch, so the reveal
  //    also has to smooth the newest committed entry — not just `live`, which
  //    never appears in that case. History renders whole.
  const lastAssistantText = useMemo(() => {
    for (let i = view.entries.length - 1; i >= 0; i -= 1) {
      const entry = view.entries[i];
      if (entry?.kind === 'assistant') return entry.text;
      if (entry?.kind === 'user') break;
    }
    return '';
  }, [view.entries]);
  const revealed = useTypewriter(view.live || lastAssistantText);
  const mountedAt = useRef(Date.now()).current;

  const send = () => {
    const prompt = text.trim();
    if (!prompt) return;
    submit.mutate({ sessionId: id, text: prompt });
    setText('');
  };

  return (
    <div className="flex h-[calc(100vh-12rem)] flex-col gap-3">
      <div className="flex items-center gap-3">
        <Link
          href="/agent"
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex items-center gap-1 rounded text-sm transition-colors outline-none focus-visible:ring-3"
        >
          <ArrowLeft className="size-4" />
          {m['settings.agent.title']()}
        </Link>
        <h1 className="truncate text-sm font-medium">
          {m['settings.agent.conversation']()}
        </h1>
      </div>
      {needsCredits ? (
        <div className="border-border bg-muted/40 flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2 text-sm">
          <span>{m['settings.agent.insufficient']()}</span>
          <Link
            href="/pricing"
            className={cn(
              buttonVariants({ size: 'sm' }),
              'min-h-11 sm:min-h-0'
            )}
          >
            {m['settings.agent.buy_credits']()}
          </Link>
        </div>
      ) : null}

      {limitHit ? (
        <p className="bg-muted text-muted-foreground rounded-md px-3 py-2 text-sm">
          {m['settings.agent.limit']()}
        </p>
      ) : null}

      <MessageScrollerProvider>
        <MessageScroller className="min-h-0 flex-1">
          <MessageScrollerViewport>
            <MessageScrollerContent className="mx-auto w-full max-w-3xl py-4">
              {view.entries.length === 0 && !view.live ? (
                <p className="text-muted-foreground py-16 text-center text-sm">
                  {m['settings.agent.placeholder']()}
                </p>
              ) : null}

              {view.entries.map((entry, index) => {
                const key = `${entry.kind}-${entry.timestamp}-${index}`;

                if (entry.kind === 'user') {
                  return (
                    <MessageScrollerItem key={key} messageId={key} scrollAnchor>
                      <Message align="end">
                        <MessageContent>
                          <Bubble align="end">
                            <BubbleContent>{entry.text}</BubbleContent>
                          </Bubble>
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  );
                }

                if (entry.kind === 'assistant') {
                  const isLast = index === view.entries.length - 1;
                  const arrivedLive =
                    Date.parse(entry.timestamp) >= mountedAt - 2000;
                  const body =
                    isLast && arrivedLive && !view.live ? revealed : entry.text;
                  const calls = entry.toolCalls ?? [];
                  return (
                    <MessageScrollerItem key={key} messageId={key}>
                      <Message>
                        <MessageContent>
                          {entry.error ? (
                            <div className="border-destructive/40 bg-destructive/10 text-destructive flex items-start gap-2 rounded-lg border px-3 py-2 text-sm">
                              <TriangleAlert className="mt-0.5 size-4 shrink-0" />
                              <span>{entry.error}</span>
                            </div>
                          ) : (
                            <>
                              {entry.thinking ? (
                                <Reasoning text={entry.thinking} />
                              ) : null}
                              <AgentMarkdown text={body} />
                              {entry.usage ? (
                                <p className="text-muted-foreground text-xs">
                                  {entry.usage.totalTokens.toLocaleString()}{' '}
                                  tokens
                                  {entry.usage.costUsd
                                    ? ` · $${entry.usage.costUsd.toFixed(4)}`
                                    : ''}
                                </p>
                              ) : null}
                            </>
                          )}
                          {calls.map((call) => (
                            <ToolTrace
                              key={call.id}
                              call={{
                                id: call.id,
                                name: call.name,
                                args: JSON.stringify(
                                  call.arguments ?? {},
                                  null,
                                  2
                                ),
                                result: resultsById.get(call.id),
                              }}
                            />
                          ))}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  );
                }

                // `tool-result` entries are folded into their call's card above.
                if (entry.kind === 'tool-result') return null;

                return null;
              })}

              {view.live ? (
                <MessageScrollerItem messageId="live">
                  <Message>
                    <MessageContent>
                      <AgentMarkdown text={revealed} />
                    </MessageContent>
                  </Message>
                </MessageScrollerItem>
              ) : null}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
      </MessageScrollerProvider>

      <PromptInput
        value={text}
        onChange={setText}
        onSend={send}
        onStop={() => abort.mutate({ sessionId: id })}
        running={running}
        disabled={submit.isPending}
      />
    </div>
  );
}

export const Route = createFileRoute('/agent/$id')({
  component: AgentSessionPage,
});
