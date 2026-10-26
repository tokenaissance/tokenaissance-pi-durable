// One tool call as a Trace line: what the model asked for, and what came back.
//
// Follows the AI Elements shape — a `TraceCollapsible` whose trigger is the step
// and whose content is the detail — instead of a bare output blob. Arguments and
// output render through `CodeBlock`, so both are highlighted and copyable.
import { TerminalIcon } from 'lucide-react';

import { useHighlightedCode } from '@/hooks/use-highlighted-code';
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

export function ToolTrace({ call }: { call: ToolCallView }) {
  const running = call.result === undefined;

  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger>
          <TraceLine status={running ? 'running' : undefined}>
            <TraceIcon>
              <TerminalIcon />
            </TraceIcon>
            <TraceTitle>{call.name}</TraceTitle>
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
              <CodeView title="Result" value={call.result} language="bash" />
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
