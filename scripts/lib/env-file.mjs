/**
 * Read a `.env.<mode>` file into an object, without pulling in a dependency.
 *
 * Deploy scripts need the same values Vite bakes at build time *and* the Worker
 * needs at runtime, and those two must not drift. Keeping one file as the source
 * and passing it to both sides is the point of this helper.
 */
import { existsSync, readFileSync } from 'node:fs';

export function loadEnvFile(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** The public URL every deployment must state; the metadata is built from it. */
export function requirePublicUrl(env, file) {
  const url = env.VITE_APP_URL;
  if (!url) throw new Error(`${file} must set VITE_APP_URL`);
  if (!/^https:\/\/[^/]+$/.test(url)) {
    throw new Error(
      `${file}: VITE_APP_URL must be an https origin without a trailing slash, got ${url}`
    );
  }
  return url;
}
