// The model's reasoning, folded away.
//
// Providers that expose it (DeepSeek's `reasoning_content`, OpenAI's `reasoning`,
// Anthropic thinking) commit it as a `thinking` block on the assistant message.
// It is shown collapsed with a one-line summary — the answer is the point, the
// reasoning is context for when you want to check it.
import { useId, useState } from 'react';
import { BrainCircuit, ChevronRight } from 'lucide-react';

import { cn } from '@/lib/utils';

export function Reasoning({
  text,
  streaming = false,
  defaultOpen,
  steps = 1,
}: {
  text: string;
  /** Open while the thought is still arriving, so it is visible as it grows. */
  streaming?: boolean;
  /**
   * Start expanded. Used for the turn that just streamed: collapsing it on commit
   * shrank the transcript by a few hundred pixels, and the browser clamped the
   * scroll position back to the top.
   */
  defaultOpen?: boolean;
  /**
   * How many assistant messages in this turn contributed reasoning. Shown when a
   * task spans several steps, so one disclosure is not mistaken for one thought.
   */
  steps?: number;
}) {
  const [open, setOpen] = useState(streaming || defaultOpen || false);
  const panelId = useId();
  const words = text.trim().split(/\s+/).length;

  return (
    // A full-width dashed box per turn read as an empty form field and drew three
    // horizontal rules down the transcript; the disclosure is now an inline line.
    <div>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-controls={panelId}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 -ml-1 flex min-h-11 items-center gap-1.5 rounded-md px-1 text-xs transition-colors outline-none focus-visible:ring-3 sm:min-h-0"
      >
        <ChevronRight
          className={cn('size-3.5 transition-transform', open && 'rotate-90')}
        />
        <BrainCircuit className="size-3.5" />
        <span>Thought process</span>
        {streaming ? <span className="opacity-60">…</span> : null}
        {steps > 1 ? <span className="opacity-60">· {steps} steps</span> : null}
        <span className="opacity-60">· {words} words</span>
      </button>
      {open ? (
        <div
          id={panelId}
          className="border-border/60 text-muted-foreground mt-1 max-h-72 overflow-auto border-s ps-3 text-xs whitespace-pre-wrap"
        >
          {text}
        </div>
      ) : null}
    </div>
  );
}
