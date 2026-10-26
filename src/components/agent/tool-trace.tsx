// One tool call as a Trace line: what the model asked for, and what came back.
//
// Follows the AI Elements shape — a `TraceCollapsible` whose trigger is the step
// and whose content is the detail — instead of a bare output blob. Arguments and
// output render through `CodeBlock`, so both are highlighted and copyable.
import { FileWarning, TerminalIcon } from 'lucide-react';

import { useHighlightedCode } from '@/hooks/use-highlighted-code';
import { binaryKind, byteLength } from '@/components/agent/binary';
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from '@/components/ui/code-block';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace';

export interface ToolCallView {
  id: string;
  name: string;
  /** Raw JSON arguments, as the model produced them. */
  args: string;
  result?: string;
}

function CodeView({
  title,
  value,
  language,
}: {
  title: string;
  value: string;
  language: string;
}) {
  // Hooks cannot be called conditionally, so each block is its own component.
  const lines = useHighlightedCode(value, language);
  return (
    <CodeBlock>
      <CodeBlockHeader>
        <CodeBlockTitle>{title}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={value} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent>
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  );
}

/**
 * How a failed call reads in one line.
 *
 * The tool layer reports failures by throwing, and the string that reaches the
 * transcript starts with the error (`Error: …`, `Command exited with code 1`) or
 * says the write was rejected. The card used to render the same neutral chip for
 * both outcomes, so a rejected write was invisible until you opened it — these
 * two regexes are the whole contract, kept in one place.
 */
const FAILED =
  /\[error\]|^(error|rejected)\b|\bcommand exited with code [1-9]/i;

/**
 * The first line of a result, trimmed to what fits on the chip.
 *
 * Two shapes reach this: a plain string (`Successfully wrote to …`), and the
 * harness envelope — `<harness>` wrapping an `[error]` line — or shell output that
 * opens with the working directory and separates sections with `---`. Both are
 * stripped so the chip shows the outcome, not the envelope.
 */
function summarize(result: string): string | undefined {
  const lines = result
    .replace(/<\/?harness>/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && line !== '---')
    // A bare absolute path is the working directory the harness prints first.
    .filter((line) => !/^\/[\w./-]+$/.test(line));
  const first = lines[0];
  if (!first) return undefined;
  const text = first.replace(/^\[error\]\s*/, '');
  return text.length > 64 ? `${text.slice(0, 63)}…` : text;
}

export function ToolTrace({ call }: { call: ToolCallView }) {
  const running = call.result === undefined;
  const failed = !running && FAILED.test(call.result ?? '');
  const summary = running ? undefined : summarize(call.result ?? '');

  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger className="min-h-11 sm:min-h-0">
          <TraceLine
            status={running ? 'running' : failed ? 'error' : undefined}
          >
            <TraceIcon>
              <TerminalIcon />
            </TraceIcon>
            <TraceTitle className="shrink-0">{call.name}</TraceTitle>
            {summary ? (
              <span className="text-muted-foreground max-w-[42ch] truncate text-xs">
                {summary}
              </span>
            ) : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <div className="space-y-2 pb-2">
            <CodeView
              title="Arguments"
              value={prettyArgs(call.args)}
              language="json"
            />
            {call.result !== undefined ? (
              binaryKind(call.result) ? (
                <p className="text-muted-foreground border-border/60 flex items-center gap-2 border-s ps-3 text-xs">
                  <FileWarning className="size-3.5 shrink-0" />
                  <span>
                    {binaryKind(call.result)} · {new Blob([call.result]).size}{' '}
                    bytes — not shown as text
                  </span>
                </p>
              ) : (
                <CodeView title="Result" value={call.result} language="bash" />
              )
            ) : null}
          </div>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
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
