// The model's reasoning, folded away.
//
// Providers that expose it (DeepSeek's `reasoning_content`, OpenAI's `reasoning`,
// Anthropic thinking) commit it as a `thinking` block on the assistant message.
// It is shown collapsed with a one-line summary — the answer is the point, the
// reasoning is context for when you want to check it.
import { useId, useState } from 'react';
import { BrainCircuit, ChevronRight } from 'lucide-react';

import { cn } from '@/lib/utils';

export function Reasoning({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const words = text.trim().split(/\s+/).length;

  return (
    <div className="border-border/60 rounded-lg border border-dashed">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-controls={panelId}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-xs transition-colors outline-none focus-visible:ring-3 sm:min-h-0"
      >
        <ChevronRight
          className={cn('size-3.5 transition-transform', open && 'rotate-90')}
        />
        <BrainCircuit className="size-3.5" />
        <span>Thought process</span>
        <span className="opacity-60">· {words} words</span>
      </button>
      {open ? (
        <div
          id={panelId}
          className="text-muted-foreground max-h-72 overflow-auto border-t px-3 py-2 text-xs whitespace-pre-wrap"
        >
          {text}
        </div>
      ) : null}
    </div>
  );
}
