/**
 * One egress policy: which URLs may leave this Worker on the model's behalf.
 *
 * Layer: Frameworks & Drivers.
 *
 * Two callers share it — the `fetch_url` tool (Browser Rendering, which is a
 * real browser on the public internet) and the loaded `exec` worker (`EGRESS`
 * as its `globalOutbound`). Two copies of a private-address check drift apart
 * the first time one of them learns about IPv6, so the policy lives here only.
 *
 * The check is on the literal host, not on DNS. A public name that resolves to
 * a private address still passes this function; catching that needs a resolver
 * or an egress filter, not a URL test. What this function does guarantee is
 * that the URL object it returns names a public host — including the numeric
 * short forms (`127.1`, `2130706433`, `0x7f.0.0.1`, `0177.0.0.1`), which the
 * WHATWG parser canonicalises to dotted-quad before we look at them.
 */

/** First octets that are never routable from the public internet. */
const BLOCKED_IPV4_HEAD =
  /^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./;

/** Throws unless `raw` is a public http(s) URL. Returns the parsed URL. */
export function assertEgressUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Not a URL: ${raw}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Only http(s) URLs can be fetched, got ${url.protocol}`);
  }

  // Credentials in the URL are a request to send a secret to a host the model
  // picked. Nothing here needs them, so they are refused rather than stripped
  // (stripping would silently change who the request authenticates as).
  if (url.username || url.password) {
    throw new Error(`Refusing a URL with credentials: ${url.origin}`);
  }

  if (isBlockedHost(url.hostname)) {
    throw new Error(`Refusing to fetch a private address: ${url.hostname}`);
  }

  return url;
}

/** True for loopback, link-local, private, unspecified and mapped addresses. */
function isBlockedHost(hostname: string): boolean {
  // A trailing dot is the DNS root: `localhost.` is still localhost.
  const host = hostname.replace(/\.$/, '').toLowerCase();

  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  // IPv6 literals keep their brackets in `URL.hostname`.
  if (host.startsWith('[') || host.includes(':')) {
    return isBlockedIpv6(host.replace(/^\[|\]$/g, ''));
  }

  // Keep the old prefix rule: it also refuses a public-looking name that
  // starts with a private literal (`127.0.0.1.example.com`).
  if (BLOCKED_IPV4_HEAD.test(host)) return true;
  return isBlockedIpv4(host);
}

/** Range checks on a canonical dotted quad; anything else is not an IPv4 literal. */
function isBlockedIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((part) =>
    /^\d{1,3}$/.test(part) ? Number(part) : Number.NaN
  );
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }

  const [a, b] = octets;
  return (
    a === 0 || // "this network", including 0.0.0.0
    a === 10 || // 10/8
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local (cloud metadata lives here)
    (a === 172 && b >= 16 && b <= 31) || // 172.16/12
    (a === 192 && b === 168) // 192.168/16
  );
}

/**
 * True for `::`, `::1`, `fc00::/7`, `fe80::/10` and IPv4-mapped/compatible
 * addresses whose embedded IPv4 is blocked. An IPv6 literal this parser cannot
 * read is refused: fail closed on the forms we have not reasoned about.
 */
function isBlockedIpv6(host: string): boolean {
  const words = ipv6Words(host);
  if (!words) return true;

  const zeroUpTo = (n: number) => words.slice(0, n).every((word) => word === 0);
  if (zeroUpTo(8)) return true; // ::
  if (zeroUpTo(7) && words[7] === 1) return true; // ::1

  const high = words[0] >> 8;
  const low = words[0] & 0xff;
  if ((high & 0xfe) === 0xfc) return true; // fc00::/7
  if (high === 0xfe && (low & 0xc0) === 0x80) return true; // fe80::/10

  // ::ffff:a.b.c.d — the embedded IPv4 is the address that actually routes.
  if (zeroUpTo(5) && words[5] === 0xffff) {
    return isBlockedIpv4(embeddedIpv4(words[6], words[7]));
  }
  // ::a.b.c.d (deprecated IPv4-compatible form).
  if (zeroUpTo(6)) return isBlockedIpv4(embeddedIpv4(words[6], words[7]));

  return false;
}

function embeddedIpv4(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/** Eight 16-bit words, or null when the literal is malformed. */
function ipv6Words(host: string): number[] | null {
  const halves = host.split('::');
  if (halves.length > 2) return null;

  const parse = (text: string): number[] =>
    text
      ? text
          .split(':')
          .map((group) =>
            /^[0-9a-f]{1,4}$/i.test(group) ? parseInt(group, 16) : Number.NaN
          )
      : [];

  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...tail].some((word) => Number.isNaN(word))) return null;

  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  const words =
    halves.length === 2
      ? [...head, ...Array.from({ length: missing }, () => 0), ...tail]
      : head;
  return words.length === 8 ? words : null;
}
