/**
 * Recognises output that is not text.
 *
 * `cat logo.png` puts the file's bytes into a string; the trace and the answer both
 * rendered that as a wall of replacement characters. Nothing here decodes anything —
 * it only decides whether showing the content as prose would be a lie.
 */
const MAGIC: [number[], string][] = [
  [[0x89, 0x50, 0x4e, 0x47], 'PNG image'],
  [[0xff, 0xd8, 0xff], 'JPEG image'],
  [[0x47, 0x49, 0x46, 0x38], 'GIF image'],
  [[0x25, 0x50, 0x44, 0x46], 'PDF document'],
  [[0x50, 0x4b, 0x03, 0x04], 'ZIP archive'],
  [[0x1f, 0x8b], 'gzip stream'],
];

export function binaryKind(text: string): string | null {
  const head = text.slice(0, 8);
  for (const [bytes, label] of MAGIC) {
    if (bytes.every((byte, i) => head.charCodeAt(i) === byte)) return label;
  }
  const sample = text.slice(0, 4096);
  if (!sample) return null;
  let odd = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13) continue;
    if (code < 32 || code === 0xfffd) odd += 1;
  }
  return odd / sample.length > 0.02 ? 'binary data' : null;
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Replaces fenced blocks whose body is not text with a one-line note. */
export function redactBinaryBlocks(markdown: string): string {
  return markdown.replace(
    /```[^\n]*\n([\s\S]*?)```/g,
    (whole, body: string) => {
      const kind = binaryKind(body);
      if (!kind) return whole;
      return `\n_${kind} · ${byteLength(body)} bytes — not shown as text_\n`;
    }
  );
}
