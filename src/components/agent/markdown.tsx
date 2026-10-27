// Markdown for agent responses.
//
// Same renderer as database-backed posts (markdown-it, `html: false`), so raw
// HTML in model output is never injected. The class carries the typography
// styles from globals.css — the theme has no typography plugin.
import MarkdownIt from 'markdown-it';

import { cn } from '@/lib/utils';
import {
  inlineImagePreviews,
  redactBinaryBlocks,
  rewriteImageSources,
} from '@/components/agent/binary';

const md = new MarkdownIt({
  html: false,
  linkify: true,
  // Models write single newlines where they mean a line break.
  breaks: true,
});

export function AgentMarkdown({
  text,
  className,
  sessionId,
}: {
  text: string;
  className?: string;
  /** Lets an answer reference a workspace image by its relative path. */
  sessionId?: string;
}) {
  return (
    <div
      className={cn('agent-markdown', className)}
      // Safe: `html: false` escapes raw HTML, so the output is the renderer's
      // own tags only.
      dangerouslySetInnerHTML={{
        __html: inlineImagePreviews(
          rewriteImageSources(md.render(redactBinaryBlocks(text)), sessionId),
          sessionId
        ),
      }}
    />
  );
}
