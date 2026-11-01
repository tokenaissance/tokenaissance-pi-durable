import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import { ArrowLeft, FolderTree, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';

import { Link } from '@/core/i18n/navigation';
import {
  conversationMissing,
  showsEmptyConversation,
} from '@/modules/agent/domain';
import {
  browserOperationStorage,
  forgetSubmission,
} from '@/lib/agent-operation';
import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages.js';
import { useAbortSession, useSubmitPrompt } from '@/hooks/use-agent-mutations';
import { useAgentView } from '@/hooks/use-agent-session';
import { useAgentSessions } from '@/hooks/use-agent-sessions';
import { useAgentStream } from '@/hooks/use-agent-stream';
import { useTypewriter } from '@/hooks/use-typewriter';
import { KeepAtBottom } from '@/components/agent/keep-at-bottom';
import { AgentMarkdown } from '@/components/agent/markdown';
import { PromptInput } from '@/components/agent/prompt-input';
import { Reasoning } from '@/components/agent/reasoning';
import { ToolTrace } from '@/components/agent/tool-trace';
import { TurnActions } from '@/components/agent/turn-actions';
import { WorkspaceSheet } from '@/components/agent/workspace-sheet';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Button, buttonVariants } from '@/components/ui/button';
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
  const sessions = useAgentSessions();
  // The page is named after the conversation, not after its type: "Conversation"
  // told the reader nothing and sat at the same weight as the back link.
  const title =
    sessions.data?.find((session) => session.id === id)?.title ??
    m['settings.agent.conversation']();
  // A conversation the server says does not exist is not one to talk to: the
  // composer would post into a 404 that the page could never show the answer to.
  const missing = conversationMissing(view);
  const submit = useSubmitPrompt();
  const abort = useAbortSession();
  const [text, setText] = useState('');
  const [limitHit, setLimitHit] = useState(false);
  const [needsCredits, setNeedsCredits] = useState(false);
  // Whether the workspace browser is open. Nothing is fetched until it is: the first
  // listing may have to start this conversation's container, which is slow.
  const [workspaceOpen, setWorkspaceOpen] = useState(false);

  // 1. The stream is the only writer of the transcript after mount.
  useAgentStream({
    sessionId: id,
    onLimitReached: useCallback(() => setLimitHit(true), []),
  });

  // A terminal stream end clears the view's `running`, but a cut-off partial can
  // still sit in `live`. The composer follows the view, not that leftover text:
  // once the transport is gone, Send (and the error banner) is the honest action.
  const running =
    !missing &&
    ((view.streamError ? false : view.running || Boolean(view.live)) ||
      submit.isPending);

  // A submission's operationId is its retry key only while the run it started
  // is still being watched. Once the host reports that run ended, the next send
  // is a new request: keeping the key would make the host dedupe a later
  // identical prompt (e.g. "continue") into the old receipt.
  const sawRunning = useRef(false);
  useEffect(() => {
    if (view.running) {
      sawRunning.current = true;
      return;
    }
    if (!sawRunning.current) return;
    sawRunning.current = false;
    forgetSubmission(browserOperationStorage(), id);
  }, [id, view.running]);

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

  // A tool that hands the model a picture (`read_image`) also carries it here as a
  // data URL. The result text says only "Image: chart.png (image/png)", so without
  // this the transcript would claim an image while showing none.
  const imagesById = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const entry of view.entries) {
      if (entry.kind === 'tool-result' && entry.images?.length) {
        map.set(entry.toolCallId, entry.images);
      }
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

  /**
   * One reasoning block per user turn.
   *
   * A five-step task produced eight separate "Thought process" disclosures, one
   * between every pair of tool cards — visual noise on a transcript that is
   * already long. This collects the thinking of every assistant message since the
   * user's prompt and renders it once, at the turn's first assistant message.
   */
  // The last assistant message: the turn still being written.
  const lastAssistantIndex = useMemo(() => {
    for (let i = view.entries.length - 1; i >= 0; i--) {
      if (view.entries[i].kind === 'assistant') return i;
    }
    return -1;
  }, [view.entries]);

  const turnReasoning = useMemo(() => {
    const map = new Map<number, { text: string; steps: number }>();
    let turnStart = -1;
    let buffer: string[] = [];
    let steps = 0;

    const flush = () => {
      if (turnStart >= 0 && steps > 0) {
        map.set(turnStart, { text: buffer.join('\n\n'), steps });
      }
      buffer = [];
      steps = 0;
    };

    view.entries.forEach((entry, index) => {
      if (entry.kind === 'user') {
        flush();
        turnStart = -1;
        return;
      }
      if (entry.kind === 'assistant' && entry.thinking) {
        // Anchor on the first assistant of the turn that actually thought: a
        // `system` entry sits between the prompt and the first reply, so
        // "user index + 1" pointed at a row that never renders a panel.
        if (turnStart < 0) turnStart = index;
        buffer.push(entry.thinking);
        steps += 1;
      }
    });
    flush();
    return map;
  }, [view.entries]);

  // The nearest preceding user message: what "retry" puts back in the composer.
  const promptBefore = (index: number): string => {
    for (let i = index - 1; i >= 0; i -= 1) {
      const entry = view.entries[i];
      if (entry?.kind === 'user') return entry.text;
    }
    return '';
  };

  const send = () => {
    const prompt = text.trim();
    if (!prompt) return;
    // No conversation to send to: `missing` is the server's own answer, not a
    // guess about the transport, so a prompt would only make a 404 louder.
    if (missing) return;
    // A retry (the turn action prefills, the reader sends) must not start a
    // second run while the host is still working on the first: Stop is the only
    // meaningful action then. `submit.isPending` is part of `running`, so this
    // also absorbs a double click on Send.
    if (running) return;
    // The hook persists/reuses the operationId per conversation; nothing to pass.
    submit.mutate({ sessionId: id, text: prompt });
    setText('');
  };

  return (
    // The shell gives `main` the space under a 3.5rem header; filling exactly that
    // is what stops the composer from covering the last line of the transcript.
    <div className="mx-auto flex h-[calc(100dvh-3.5rem)] w-full flex-col">
      <header className="flex shrink-0 items-center gap-1 px-4 py-2 md:px-6">
        <Link
          href="/agent"
          aria-label={m['settings.agent.title']()}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex size-11 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-3 sm:size-8"
        >
          <ArrowLeft className="size-4" />
        </Link>
        <h1 className="min-w-0 flex-1 truncate text-base font-medium">
          {title}
        </h1>
        {/* Where the work is: the files the agent wrote are the conversation's
            output, and the transcript only shows the ones it happened to preview. */}
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-11 shrink-0 sm:size-8"
          aria-label={m['settings.agent.workspace.browse']()}
          onClick={() => setWorkspaceOpen(true)}
        >
          <FolderTree className="size-4" aria-hidden />
        </Button>
      </header>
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

      {/* autoScroll defaults to false in the primitive: without it the view stays
          at scrollTop 0 while the answer grows below the fold, which reads as the
          page jumping to the top. "following-bottom" stops as soon as the reader
          scrolls up. */}
      <MessageScrollerProvider autoScroll defaultScrollPosition="end">
        <KeepAtBottom signal={view.entries.length} />
        <MessageScroller className="min-h-0 flex-1">
          <MessageScrollerViewport>
            <MessageScrollerContent className="mx-auto w-full max-w-3xl px-4 pb-24 sm:pb-16 md:px-6">
              {missing ? (
                // The server says this conversation does not exist (a foreign
                // id, or one that was removed). Saying so beats rendering an
                // empty transcript with a composer that posts into a 404.
                <div
                  role="alert"
                  className="flex flex-col items-center gap-2 py-16 text-center"
                >
                  <p className="text-sm font-medium">
                    {m['settings.agent.not_found_title']()}
                  </p>
                  <p className="text-muted-foreground text-sm">
                    {m['settings.agent.not_found_body']()}
                  </p>
                  <Link
                    href="/agent"
                    className={cn(
                      buttonVariants({ variant: 'outline', size: 'sm' }),
                      'mt-2 min-h-11 sm:min-h-0'
                    )}
                  >
                    {m['settings.agent.not_found_action']()}
                  </Link>
                </div>
              ) : null}

              {!missing && view.streamError ? (
                // The stream ended for good. Say why and offer a way back; an
                // endless spinner reads as "still working" when nothing is.
                <div
                  role="alert"
                  className="border-destructive/40 bg-destructive/10 text-destructive mb-4 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm"
                >
                  <TriangleAlert className="size-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1">{view.streamError}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-9"
                    onClick={() => window.location.reload()}
                  >
                    {m['common.error.retry']()}
                  </Button>
                </div>
              ) : null}

              {showsEmptyConversation(view) ? (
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
                  // A committed entry renders its own text. Re-typing it on commit
                  // reset the reveal to nothing (measured: 179 characters → 6) and
                  // the collapse was what made the page jump; the typewriter is for
                  // text that has not been committed yet.
                  const body = entry.text;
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
                              {(() => {
                                const turn = turnReasoning.get(index);
                                if (!turn) return null;
                                return (
                                  <Reasoning
                                    text={turn.text}
                                    steps={turn.steps}
                                    // Only the turn still being written opens; a
                                    // five-step task otherwise left five walls of
                                    // thought expanded in the transcript.
                                    defaultOpen={
                                      view.running &&
                                      index === lastAssistantIndex
                                    }
                                  />
                                );
                              })()}
                              <AgentMarkdown text={body} sessionId={id} />
                            </>
                          )}
                          {calls.map((call) => (
                            <ToolTrace
                              sessionId={id}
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
                              images={imagesById.get(call.id)}
                            />
                          ))}
                          {/* The turn's price and its actions close the turn: the
                              price used to sit between the sentence and the tool
                              card, where it read as the price of that sentence. */}
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                            {/* The price sits on the timestamp instead of in a line of its
                                own: every turn carried "1,398 tokens · $0.0001" above the
                                actions, which is a lot of ink for a number nobody reads
                                mid-conversation. Hover (or focus) still shows it. */}
                            <span aria-hidden className="flex-1" />
                            <TurnActions
                              usage={
                                entry.usage
                                  ? `${entry.usage.totalTokens.toLocaleString()} tokens${
                                      entry.usage.costUsd
                                        ? ` · $${entry.usage.costUsd.toFixed(4)}`
                                        : ''
                                    }`
                                  : undefined
                              }
                              text={entry.text}
                              timestamp={entry.timestamp}
                              onRetry={
                                promptBefore(index)
                                  ? () => {
                                      setText(promptBefore(index));
                                      document
                                        .querySelector<HTMLTextAreaElement>(
                                          'textarea'
                                        )
                                        ?.focus();
                                    }
                                  : undefined
                              }
                            />
                          </div>
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  );
                }

                // `tool-result` entries are folded into their call's card above.
                if (entry.kind === 'tool-result') return null;

                return null;
              })}

              {view.liveThinking || view.live ? (
                <MessageScrollerItem messageId="live">
                  <Message>
                    <MessageContent>
                      {/* The thought appears while it is being produced, not when
                          the message commits with the answer. */}
                      {view.liveThinking ? (
                        <Reasoning text={view.liveThinking} streaming />
                      ) : null}
                      {view.live ? (
                        <AgentMarkdown text={revealed} sessionId={id} />
                      ) : null}
                    </MessageContent>
                  </Message>
                </MessageScrollerItem>
              ) : null}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton className="ring-border inset-s-auto end-3 bottom-3 min-h-11 min-w-11 translate-x-0 ring-1 sm:end-4 sm:bottom-4 sm:size-8 sm:min-h-0 sm:min-w-0" />
        </MessageScroller>
      </MessageScrollerProvider>

      <WorkspaceSheet
        sessionId={id}
        open={workspaceOpen}
        onOpenChange={setWorkspaceOpen}
      />

      <div className="bg-background shrink-0 border-t px-4 py-3 md:px-6">
        {/* The support bubble is fixed to the viewport's bottom-right corner; keep
            the composer's own controls out from under it on a phone. */}
        <div className="mx-auto w-full max-w-3xl pe-16 sm:pe-0">
          <PromptInput
            value={text}
            onChange={setText}
            onSend={send}
            onStop={() => abort.mutate({ sessionId: id })}
            running={running}
            // A missing conversation is read-only here, not merely quiet.
            disabled={submit.isPending || missing}
          />
        </div>
      </div>
    </div>
  );
}

export const Route = createFileRoute('/agent/$id')({
  component: AgentSessionPage,
});
