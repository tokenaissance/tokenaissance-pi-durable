// Reveals streaming text at a steady rate, so an answer that arrives in a few
// large frames still reads like it is being typed.
//
// Why this is needed even though the provider streams: pi derives its
// `message_update` changes from whole-message writes, so a coarse provider
// produces `{type:'message'}` changes carrying the full text rather than
// `text_delta` chunks (its `text_delta` only appears when pi itself appends to
// the live document). Without smoothing, one commit that adds forty characters
// appears as one lump.
import { useEffect, useRef, useState } from 'react';

export function useTypewriter(text: string, charsPerFrame = 2): string {
  const [shown, setShown] = useState('');
  const targetRef = useRef(text);
  const shownRef = useRef('');

  // The animation loop reads the latest target without being restarted by it.
  targetRef.current = text;

  useEffect(() => {
    // Motion is decoration here: with reduced motion requested, hand the text
    // over in one step instead of animating it.
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      shownRef.current = targetRef.current;
      setShown(targetRef.current);
      return;
    }

    let frame = 0;
    const tick = () => {
      const target = targetRef.current;
      const current = shownRef.current;

      if (!target.startsWith(current)) {
        // The text was replaced (a new run, or a snapshot rebuilt the view):
        // start again instead of animating from a stale prefix.
        shownRef.current = target.slice(
          0,
          Math.min(charsPerFrame, target.length)
        );
        setShown(shownRef.current);
      } else if (current.length < target.length) {
        shownRef.current = target.slice(0, current.length + charsPerFrame);
        setShown(shownRef.current);
      }

      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [charsPerFrame]);

  // Keep the hook's own copy in step when text shrinks to something already shown.
  useEffect(() => {
    if (text.length < shownRef.current.length) {
      shownRef.current = text;
      setShown(text);
    }
  }, [text]);

  return shown;
}
