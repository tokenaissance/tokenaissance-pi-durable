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

const IMAGE = /\.(png|jpe?g|gif|webp|avif)\b/i;

/** The image a tool call names, from its arguments or its command line. */
export function imagePathIn(args: string): string | null {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    for (const key of ['path', 'file_path', 'file', 'target']) {
      const value = parsed[key];
      if (typeof value === 'string' && IMAGE.test(value)) return value;
    }
  } catch {
    // Not JSON: fall through to the raw text.
  }
  const match = args.match(/[\w./-]*[\w-]\.(?:png|jpe?g|gif|webp|avif)/i);
  return match ? match[0] : null;
}

export function isImageKind(kind: string | null): boolean {
  return kind !== null && /image/i.test(kind);
}

/**
 * The preview URL for a tool call, or null when there is nothing to show.
 *
 * A reader who asks to see an image means the image. So the decision does not
 * depend on the command naming the file: any image path mentioned by the call or by
 * its output is enough, and a binary result with a recognisable name is enough on
 * its own.
 */
export function previewUrlFor(input: {
  args: string;
  result?: string;
  sessionId?: string;
}): string | null {
  const { args, result, sessionId } = input;
  if (!sessionId) return null;
  const path = imagePathIn(args) ?? (result ? imagePathIn(result) : null);
  if (!path) return null;
  return `/api/agent/sessions/${sessionId}/files?path=${encodeURIComponent(path)}`;
}

/** Rewrites relative image references in rendered HTML to the preview endpoint. */
export function rewriteImageSources(
  html: string,
  sessionId: string | undefined
): string {
  if (!sessionId) return html;
  return html.replace(
    /(<img[^>]+src=")([^"]+)(")/g,
    (whole, before: string, src: string, after: string) => {
      if (/^(https?:|data:|\/)/i.test(src)) return whole;
      if (!IMAGE.test(src)) return whole;
      return `${before}/api/agent/sessions/${sessionId}/files?path=${encodeURIComponent(src)}${after}`;
    }
  );
}

const INLINE_IMAGE = /^[\w./-]+\.(png|jpe?g|gif|webp|avif)$/i;

/**
 * Is this inline code a reference to a workspace image?
 *
 * Models write "**File:** `chart.png`" — a path in backticks, not markdown image syntax —
 * and the reader is left looking at a filename. Only a bare path with a raster extension
 * qualifies; anything with spaces, a protocol, or prose stays code.
 */
export function inlineImagePath(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (/^[a-z]+:/i.test(trimmed)) return null;
  if (trimmed.startsWith('/workspace/')) {
    return INLINE_IMAGE.test(trimmed.slice('/workspace/'.length))
      ? trimmed
      : null;
  }
  return INLINE_IMAGE.test(trimmed) && !trimmed.startsWith('/')
    ? trimmed
    : null;
}

/**
 * Renders an inline code span that names a workspace image as the image *and* the code.
 *
 * Models write "**File:** `chart.png`" instead of markdown image syntax, so the reader got
 * a filename and no picture. This keeps the filename readable and puts the picture next to
 * it; `onerror` removes the image, so a path that does not resolve looks exactly like it
 * did before. String post-processing rather than a markdown-it renderer rule, because the
 * renderer is a module singleton and two requests with different conversations would
 * overwrite each other's rule.
 */
function imageUrl(sessionId: string, path: string): string {
  return `/api/agent/sessions/${sessionId}/files?path=${encodeURIComponent(path)}`;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function inlineImagePreviews(
  html: string,
  sessionId: string | undefined
): string {
  if (!sessionId) return html;
  // `fenced` keeps `<pre>` blocks out of the rewrite: a code block whose only line is
  // `chart.png` is an example, not a reference to a file.
  const parts = html.split(/(<pre[\s\S]*?<\/pre>)/);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return part;
      // Only a code span that ends its paragraph becomes a picture. Mid-sentence paths
      // ("run `chart.png` now") stay code: an image between two words breaks the line.
      return part.replace(
        /<p>([\s\S]*?)<code>([^<]*)<\/code>\s*<\/p>/g,
        (whole, before: string, inner: string) => {
          const path = inlineImagePath(decodeEntities(inner));
          if (!path) return whole;
          const url = imageUrl(sessionId, path);
          const caption = `<figcaption><code>${inner}</code></figcaption>`;
          return [
            `<p>${before}</p>`,
            `<figure class="agent-inline-figure">`,
            `<a href="${url}" target="_blank" rel="noopener noreferrer">`,
            `<img src="${url}" alt="" loading="lazy" class="agent-inline-image"`,
            ` onerror="this.closest('figure').remove()">`,
            `</a>${caption}</figure>`,
          ].join('');
        }
      );
    })
    .join('');
}
