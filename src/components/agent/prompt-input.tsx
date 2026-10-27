// Composer for one conversation.
//
// Enter sends, Shift+Enter breaks the line, and the box grows with the text —
// the behaviour a chat composer is expected to have. `running` decides whether
// Stop is offered, so the two buttons are never shown at once.
import { useEffect, useRef } from 'react';
import { Send, Square } from 'lucide-react';

import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages.js';
import { buttonVariants } from '@/components/ui/button';

export function PromptInput({
  value,
  onChange,
  onSend,
  onStop,
  running,
  disabled,
}: {
  value: string;
  onChange: (next: string) => void;
  onSend: () => void;
  onStop: () => void;
  running: boolean;
  disabled?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  // Grow to fit, up to a limit so a long paste does not swallow the transcript.
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }, [value]);

  return (
    <div className="flex items-end gap-2">
      <textarea
        ref={ref}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            if (!running) onSend();
          }
        }}
        rows={1}
        placeholder={m['settings.agent.placeholder']()}
        className="bg-background max-h-[200px] flex-1 resize-none rounded-lg border px-3 py-2 text-sm"
      />
      {running ? (
        <button
          type="button"
          className={cn(
            buttonVariants({ variant: 'outline' }),
            'min-h-11 sm:min-h-0'
          )}
          onClick={onStop}
        >
          <Square className="size-4 sm:mr-2" />
          <span className="hidden sm:inline">{m['settings.agent.stop']()}</span>
        </button>
      ) : (
        <button
          type="button"
          className={cn(buttonVariants(), 'min-h-11 sm:min-h-0')}
          disabled={disabled || !value.trim()}
          onClick={onSend}
          aria-label={m['settings.agent.send']()}
          title={m['settings.agent.send']()}
        >
          <Send className="size-4 sm:mr-2" />
          {/* The label is desktop-only: at 375px it took a third of the row and the
              placeholder wrapped inside the input. */}
          <span className="hidden sm:inline">{m['settings.agent.send']()}</span>
        </button>
      )}
    </div>
  );
}
