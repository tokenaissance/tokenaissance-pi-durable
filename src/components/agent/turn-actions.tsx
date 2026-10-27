// What you can do with a finished turn: read when it happened, take the text, or
// put the prompt back in the composer.
//
// Copy is instant and silent (a check for a moment, no toast). Retry prefills
// rather than re-submitting: the transcript is the record of what was asked, and
// silently appending a second identical prompt would make it a worse record.
import { useEffect, useState } from 'react';
import { Check, Copy, RotateCcw } from 'lucide-react';

import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages.js';
import { buttonVariants } from '@/components/ui/button';

export function TurnActions({
  text,
  timestamp,
  usage,
  onRetry,
}: {
  text: string;
  timestamp: string;
  /** "1,398 tokens · $0.0001" — shown on hover, not printed on every turn. */
  usage?: string;
  /** Puts the prompt that produced this turn back in the composer. */
  onRetry?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  // The timestamp is the reader's local time: rendering it on the server would
  // bake the server's locale and time zone into the HTML.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard denied (permissions, insecure context): leave the turn as is.
    }
  };

  const at = mounted ? new Date(timestamp) : null;
  const time =
    at && !Number.isNaN(at.getTime())
      ? at.toLocaleTimeString(undefined, {
          hour: '2-digit',
          minute: '2-digit',
        })
      : null;

  return (
    <div className="text-muted-foreground flex items-center gap-0.5 text-xs">
      {at ? (
        <time
          dateTime={at.toISOString()}
          title={usage}
          className="tabular-nums"
        >
          {time}
        </time>
      ) : null}
      {text ? (
        <button
          type="button"
          onClick={copy}
          aria-label={
            copied ? m['settings.agent.copied']() : m['settings.agent.copy']()
          }
          title={
            copied ? m['settings.agent.copied']() : m['settings.agent.copy']()
          }
          className={cn(
            buttonVariants({ variant: 'ghost', size: 'icon-xs' }),
            'min-h-11 min-w-11 sm:min-h-0 sm:min-w-0'
          )}
        >
          {copied ? <Check /> : <Copy />}
        </button>
      ) : null}
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          aria-label={m['settings.agent.retry']()}
          title={m['settings.agent.retry']()}
          className={cn(
            buttonVariants({ variant: 'ghost', size: 'icon-xs' }),
            'min-h-11 min-w-11 sm:min-h-0 sm:min-w-0'
          )}
        >
          <RotateCcw />
        </button>
      ) : null}
    </div>
  );
}
