// Makes `cloudflare:workers` resolvable under `node --test`, by loading the stub in
// `cloudflare-workers.mjs` as a module customization hook. Import this before the test
// files: `node --import ./tests/stubs/register.mjs --import tsx --test ...`.
import { register } from 'node:module';

register('./cloudflare-workers.mjs', import.meta.url);
