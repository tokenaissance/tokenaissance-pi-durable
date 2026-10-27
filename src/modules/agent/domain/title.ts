/**
 * A conversation's name, from its first prompt.
 *
 * A prompt is often a command, and the raw first 80 characters of one reads as
 * `Run exactly: python3 -c "open('inline.png','wb').write(bytes.fromhex('89504e...` — the
 * name of the thing, with none of the information. This keeps the prose and drops the code:
 *
 * - fenced blocks are removed, and inline code is replaced by its own content only when it
 *   is short (`chart.png` is a name; a 300-character hex blob is not);
 * - a prompt that is *only* a command gets a readable prefix from its first words rather
 *   than a truncated literal;
 * - the cut is made at a word boundary, so a title never ends mid-word.
 */
export function deriveTitle(text: string, limit = 60): string {
  let value = text.replace(/```[\s\S]*?```/g, ' ');

  value = value.replace(/`([^`]*)`/g, (_, inner: string) =>
    inner.length <= 24 ? ` ${inner} ` : ' '
  );

  // Markdown markers are removed at the start of a line only: a global strip ate the `>`
  // in `printf 'hello' > greeting.txt` and silently rewrote the command.
  value = value
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/^\s*>\s*/gm, '')
    .replace(/\*\*|__/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // "Run exactly: python3 -c …" names the instruction, not the work. Drop the filler so the
  // title starts at the part that differs between conversations.
  value = value.replace(
    /^(?:please\s+)?(?:run|execute|try)\s+(?:exactly\b[\s:,-]*)?[:,-]?\s*/i,
    ''
  );

  if (!value) {
    // Nothing but code: fall back to the first line, which is at least honest.
    const firstLine =
      text
        .split('\n')
        .map((line) =>
          line
            .replace(/^\s*```\w*/, '')
            .replace(/`/g, '')
            .trim()
        )
        .find(Boolean) ?? '';
    value = firstLine.replace(/\s+/g, ' ').trim();
  }

  if (value.length <= limit) return value;

  const cut = value.slice(0, limit);
  const lastSpace = cut.lastIndexOf(' ');
  const head = lastSpace > limit * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${head.replace(/[,;:.\s]+$/, '')}…`;
}
