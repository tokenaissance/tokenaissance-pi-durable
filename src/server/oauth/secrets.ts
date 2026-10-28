import type { Secrets } from './ports';

const toB64url = (bytes: Uint8Array) =>
  Buffer.from(bytes).toString('base64url');

/**
 * WebCrypto-backed randomness and hashing. The Worker and Node both expose the
 * same `crypto` global, so one adapter serves production and tests.
 */
export function createSecrets(): Secrets {
  return {
    random(bytes = 32) {
      const data = new Uint8Array(bytes);
      crypto.getRandomValues(data);
      return toB64url(data);
    },

    randomString(alphabet, length) {
      if (alphabet.length < 2 || alphabet.length > 255)
        throw new Error('randomString needs an alphabet of 2..255 characters');
      const out: string[] = [];
      // Rejection sampling keeps the draw uniform: drop byte values above the
      // largest multiple of the alphabet size.
      const limit = 256 - (256 % alphabet.length);
      while (out.length < length) {
        const buffer = new Uint8Array(length - out.length);
        crypto.getRandomValues(buffer);
        for (const byte of buffer) {
          if (byte >= limit) continue;
          out.push(alphabet[byte % alphabet.length]);
          if (out.length === length) break;
        }
      }
      return out.join('');
    },

    async sha256(value) {
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(value)
      );
      return toB64url(new Uint8Array(digest));
    },

    equals(a, b) {
      if (a.length !== b.length) return false;
      let diff = 0;
      for (let i = 0; i < a.length; i += 1)
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
      return diff === 0;
    },
  };
}
