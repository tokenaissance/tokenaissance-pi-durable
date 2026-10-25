#!/usr/bin/env sh
# Local Cloudflare dev with the project's own config flow.
#
# Why this script exists: `pnpm dev` runs Vite in Node, which never sees the
# Worker's bindings, so agent routes answer "AUTH_SECRET is missing" and model
# credentials are unavailable. Testing real workers behaviour needs
# `wrangler dev` on the Cloudflare build.
#
# The wrangler config is generated into .output/server by `pnpm cf:build`, and
# wrangler reads `.dev.vars` from the config's own directory — so the repo-root
# `.dev.vars` (gitignored) is copied next to the generated config on each run.
# Keeping the secrets in a file, rather than in --var flags, keeps them out of
# `ps` output and out of shell history.
#
#   .dev.vars (repo root, never committed)
#   ---
#   AUTH_SECRET=<openssl rand -base64 32>
#   VITE_APP_URL=http://127.0.0.1:8787
#   CLOUDFLARE_ACCOUNT_ID=<account id>
#   CLOUDFLARE_API_KEY=<API token with Workers AI permission>
#   # AI_PROVIDER=faux   # uncomment to run the deterministic provider instead
set -eu

cd "$(dirname "$0")/.."

pnpm cf:build

if [ -f .dev.vars ]; then
  cp .dev.vars .output/server/.dev.vars
  echo "dev:cf: copied .dev.vars next to the generated config"
else
  echo "dev:cf: no .dev.vars at repo root — model credentials will be missing" >&2
fi

exec npx wrangler dev \
  --config .output/server/wrangler.json \
  --port "${PORT:-8787}" \
  --ip 127.0.0.1 \
  --persist-to .wrangler/state \
  "$@"
