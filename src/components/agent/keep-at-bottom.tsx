// Keeps the transcript pinned to the newest message across a commit.
//
// Streaming keeps the view at the bottom on its own. A commit replaces the live
// block with an entry and the content can get shorter (a streamed thought is
// re-rendered, a typewriter restarts), the browser then clamps `scrollTop` to the
// new maximum — and the clamp looks exactly like the reader scrolling up, so the
// scroller's own follow mode switches off. This re-pins after every commit unless
// the reader had already scrolled away.
import { useEffect, useRef } from 'react';

import { useMessageScroller } from '@/components/ui/message-scroller';

export function KeepAtBottom({ signal }: { signal: number }) {
  const { scrollToEnd } = useMessageScroller();
  const viewport = useRef<HTMLElement | null>(null);
  const atBottom = useRef(true);

  useEffect(() => {
    const el = document.querySelector<HTMLElement>(
      '[data-slot="message-scroller-viewport"]'
    );
    viewport.current = el;
    if (!el) return;
    const onScroll = () => {
      atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (!atBottom.current) return;
    const frame = requestAnimationFrame(() =>
      scrollToEnd({ behavior: 'auto' })
    );
    return () => cancelAnimationFrame(frame);
  }, [signal, scrollToEnd]);

  return null;
}
