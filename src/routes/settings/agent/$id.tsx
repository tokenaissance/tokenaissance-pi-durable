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
import { ToolCallCard, type ToolCallView } from '@/components/agent/tool-call';

function AgentSessionPage() {
  const { id } = Route.useParams();
  const view = useAgentView(id);
  const submit = useSubmitPrompt();
  const abort = useAbortSession();
  const [text, setText] = useState('');
  const [limitHit, setLimitHit] = useState(false);
  const scrollerRef = useRef<HTMLDivElement>(null);

  // 1. The stream is the only writer of the transcript after mount.
  useAgentStream({
    sessionId: id,
    onLimitReached: useCallback(() => setLimitHit(true), []),
  });

  const running = Boolean(view.live) || submit.isPending;

  // A rejected submit (quota, auth, a dead object) must say so: without this the
  // composer clears the text and nothing appears to happen.
  useEffect(() => {
    if (submit.error) toast.error(submit.error.message);
  }, [submit.error]);
  useEffect(() => {
    if (abort.error) toast.error(abort.error.message);
  }, [abort.error]);

  // 2. Pair each tool result with the call that produced it. The transcript
  //    carries the request on the assistant entry (`toolCalls`, no id) and the
  //    output on a `tool-result` entry keyed by call id, so the two are matched
  //    in order: a result settles the oldest unpaired call.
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

  // 3. A whole-message provider commits the answer in one batch, so the
  //    typewriter also has to smooth the newest committed entry — not just the
  //    live text, which never appears in that case.
  const lastAssistantText = useMemo(() => {
    for (let i = view.entries.length - 1; i >= 0; i -= 1) {
      const entry = view.entries[i];
      if (entry?.kind === 'assistant') return entry.text;
      if (entry?.kind === 'user') break;
    }
    return '';
  }, [view.entries]);
  const revealed = useTypewriter(view.live || lastAssistantText);
  // Entries that were already there when the page opened must render whole; only
  // a response that lands while we watch gets the reveal.
  const mountedAt = useRef(Date.now()).current;

  // 4. Follow the newest content, the way a chat transcript should.
  useEffect(() => {
    const node = scrollerRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [view.entries.length, revealed.length]);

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

      <div ref={scrollerRef} className="flex-1 overflow-y-auto pr-1">
        <div className="mx-auto max-w-3xl space-y-5 py-4">
          {view.entries.length === 0 && !view.live ? (
            <p className="text-muted-foreground py-16 text-center text-sm">
              {m['settings.agent.placeholder']()}
            </p>
          ) : null}

          {view.entries.map((entry, index) => {
            const key = `${entry.kind}-${entry.timestamp}-${index}`;

            if (entry.kind === 'user') {
              return (
                <div key={key} className="flex justify-end">
                  <div className="bg-primary text-primary-foreground max-w-[85%] rounded-2xl px-4 py-2 text-sm whitespace-pre-wrap">
                    {entry.text}
                  </div>
                </div>
              );
            }

            if (entry.kind === 'assistant') {
              const isLast = index === view.entries.length - 1;
              const arrivedLive =
                Date.parse(entry.timestamp) >= mountedAt - 2000;
              const body =
                isLast && arrivedLive && !view.live ? revealed : entry.text;
              return (
                <div key={key} className="space-y-2">
                  {entry.error ? (
                    <div className="border-destructive/40 bg-destructive/10 text-destructive flex items-start gap-2 rounded-lg border px-3 py-2 text-sm">
                      <TriangleAlert className="mt-0.5 size-4 shrink-0" />
                      <span>{entry.error}</span>
                    </div>
                  ) : (
                    <AgentMarkdown text={body} />
                  )}
                </div>
              );
            }

            if (entry.kind === 'tool-result') {
              const call = toolsByIndex[index];
              if (!call) return null;
              return <ToolCallCard key={key} call={call} />;
            }

            return null;
          })}

          {view.live ? <AgentMarkdown text={revealed} /> : null}
        </div>
      </div>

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
