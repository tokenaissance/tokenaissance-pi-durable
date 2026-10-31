/**
 * The credential a loaded `exec` worker presents to the egress proxy.
 *
 * Layer: Frameworks & Drivers.
 *
 * The deployment secret (`AGENT_EGRESS_SECRET`) authenticates the request path
 * to the proxy. The loaded worker must never see it: user code runs in that
 * worker, and a secret it can read is a secret its code can exfiltrate. So the
 * parent derives a token instead — `HMAC-SHA256(secret, "egress:v1:<conversation>")`
 * — which is useful only against the proxy, only for the conversation that was
 * loaded, and reveals nothing about the key.
 *
 * The proxy accepts either the deployment secret itself (a trusted in-Worker
 * caller) or a derived token. Both fail closed: no secret in the header means
 * `403`, and no `AGENT_EGRESS_SECRET` on the deployment means `503`.
 */

const encoder = new TextEncoder();

/** Prefix so a derived token is distinguishable from the raw deployment secret. */
const TOKEN_PREFIX = 'v1';

/** What a token signs. The conversation id is the only variable. */
function signedMessage(conversationId: string): string {
  return `egress:${TOKEN_PREFIX}:${conversationId}`;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(message)
  );
  return [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Mint the token the loaded worker for `conversationId` presents.
 *
 * `encodeURIComponent` keeps the token parseable when a conversation id ever
 * contains a dot; pi's ids are numeric today, but the format should not depend
 * on that.
 */
export async function mintEgressToken(
  secret: string,
  conversationId: string
): Promise<string> {
  const mac = await hmacHex(secret, signedMessage(conversationId));
  return `${TOKEN_PREFIX}.${encodeURIComponent(conversationId)}.${mac}`;
}

/**
 * True when `presented` is a token this deployment minted.
 *
 * The comparison is constant-time in the MAC. The conversation id is not
 * secret: it is signed, not encrypted, and the signature is what authorizes.
 */
export async function verifyEgressToken(
  secret: string,
  presented: string
): Promise<boolean> {
  const match = /^v1\.([^.]+)\.([0-9a-f]{64})$/.exec(presented);
  if (!match) return false;

  let conversationId: string;
  try {
    conversationId = decodeURIComponent(match[1]);
  } catch {
    return false;
  }
  if (!conversationId) return false;

  const expected = await hmacHex(secret, signedMessage(conversationId));
  return timingSafeEqual(expected, match[2]);
}

/**
 * Compare two strings without leaking the first differing position.
 *
 * Used for the deployment secret itself as well: a plain `===` returns as soon
 * as a byte differs, which is enough to recover a secret one byte at a time
 * from a fast endpoint.
 */
export function timingSafeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) {
    difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return difference === 0;
}
