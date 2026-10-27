/**
 * Whether a file is binary, judged from its first bytes.
 *
 * `read` decodes with a lenient `TextDecoder`, so a PNG or a zip arrives as a wall
 * of `U+FFFD` — the model sees mojibake and cannot tell a truncated text file from
 * an image it was never allowed to see. Two signals, both cheap and both from the
 * head of the file:
 *
 * - a NUL byte: ASCII text never has one, and the common binary formats have one
 *   within the first few hundred bytes (PNG, zip, ELF, PDF object streams);
 * - invalid UTF-8: a byte sequence that cannot be text. A multi-byte character can
 *   straddle the sniff boundary, so the trailing 1–3 bytes are trimmed before the
 *   strict decode is trusted.
 *
 * The judgement is deliberately conservative — it only answers "this cannot be
 * text", never "this is text".
 */

/** How much of the file decides. Enough for every header format we care about. */
export const TEXT_SNIFF_BYTES = 8192;

export function looksBinary(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, TEXT_SNIFF_BYTES);
  if (head.includes(0)) return true;

  if (head.length === 0) return false;
  const strict = new TextDecoder('utf-8', { fatal: true });
  // Trim 0–3 bytes: a character split by the cutoff is not evidence of binary.
  // A head shorter than the trim is still invalid — it must not fall through to
  // "text" just because there is nothing left to decode.
  for (let trim = 0; trim <= 3; trim += 1) {
    const end = head.length - trim;
    if (end <= 0) break;
    try {
      strict.decode(head.subarray(0, end));
      return false;
    } catch {
      // Try the next shorter boundary.
    }
  }
  return true;
}
