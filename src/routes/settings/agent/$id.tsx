import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import { TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';

import { m } from '@/paraglide/messages.js';
import { useAbortSession, useSubmitPrompt } from '@/hooks/use-agent-mutations';
import { useAgentView } from '@/hooks/use-agent-session';
import { useAgentStream } from '@/hooks/use-agent-stream';
import { useTypewriter } from '@/hooks/use-typewriter';
import { AgentMarkdown } from '@/components/agent/markdown';
import { PromptInput } from '@/components/agent/prompt-input';
import { ToolTrace, type ToolCallView } from '@/components/agent/tool-trace';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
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

  // 1. The stream is the only writer of the transcript after mount.
  useAgentStream({
    sessionId: id,
    onLimitReached: useCallback(() => setLimitHit(true), []),
  });

  const running = Boolean(view.live) || submit.isPending;

  // 2. A rejected submit (quota, auth, a dead object) must say so: without this
  //    the composer clears the text and nothing appears to happen.
  useEffect(() => {
    if (submit.error) toast.error(submit.error.message);
  }, [submit.error]);
  useEffect(() => {
    if (abort.error) toast.error(abort.error.message);
  }, [abort.error]);

  // 3. Pair each tool result with the call that produced it: the request lives on
  //    the assistant entry (`toolCalls`), the output on its own entry, matched in
  //    order because a result settles the oldest unpaired call.
  const toolsByIndex = useMemo(() => {
    let pending: ToolCallView[] = [];
    let index = 0;
    return view.entries.map((entry) => {
      if (entry.kind === 'assistant' && entry.toolCalls?.length) {
        pending = entry.toolCalls.map((call) => ({
          id: call.id,
          name: call.name,
          args: JSON.stringify(call.arguments ?? {}, null, 2),
        }));
        return null;
      }
      if (entry.kind === 'tool-result') {
        const call = pending.shift();
        return call
          ? { ...call, result: entry.result }
          : {
              id: `${entry.timestamp}-${index++}`,
              name: 'tool',
              args: '{}',
              result: entry.result,
            };
      }
      return null;
    });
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
                            <AgentMarkdown text={body} />
                          )}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  );
                }

                if (entry.kind === 'tool-result') {
                  const call = toolsByIndex[index];
                  if (!call) return null;
                  return (
                    <MessageScrollerItem key={key} messageId={key}>
                      <ToolTrace call={call} />
                    </MessageScrollerItem>
                  );
                }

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

export const Route = createFileRoute('/settings/agent/$id')({
  component: AgentSessionPage,
});
