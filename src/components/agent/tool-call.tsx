// One tool call: what the model asked for, and what came back.
//
// The transcript stores the request on the assistant entry (`toolCalls`) and the
// output on a `tool-result` entry, so the pair is reconstructed by call id.
import { ChevronRight, Terminal } from 'lucide-react';

import { cn } from '@/lib/utils';

export interface ToolCallView {
  id: string;
  name: string;
  /** Raw JSON arguments, as the model produced them. */
  args: string;
  result?: string;
}

export function ToolCallCard({ call }: { call: ToolCallView }) {
  return (
    <details className="group bg-muted/40 rounded-lg border">
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm">
        <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" />
        <Terminal className="size-4 shrink-0 opacity-70" />
        <span className="font-mono text-xs font-medium">{call.name}</span>
        {call.result === undefined ? (
          <span className="text-muted-foreground ml-auto text-xs">
            running…
          </span>
        ) : null}
      </summary>
      <div className="space-y-2 border-t px-3 py-2">
        <div>
          <div className="text-muted-foreground mb-1 text-xs">Arguments</div>
          <pre className="bg-background/60 overflow-x-auto rounded p-2 text-xs">
            {prettyArgs(call.args)}
          </pre>
        </div>
        {call.result !== undefined ? (
          <div>
            <div className="text-muted-foreground mb-1 text-xs">Result</div>
            <pre
              className={cn(
                'bg-background/60 max-h-72 overflow-auto rounded p-2 text-xs whitespace-pre-wrap'
              )}
            >
              {call.result}
            </pre>
          </div>
        ) : null}
      </div>
    </details>
  );
}

function prettyArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    // Not JSON (or a partial stream): show it as it is.
    return args;
  }
}
