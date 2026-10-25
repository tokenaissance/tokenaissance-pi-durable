# Sandbox image for the Sandbox Durable Object.
#
# The SDK ships no image; it ships `sandbox-shim`, the Linux helper that `Files`,
# `S3Mount` and `DirectoryBackup` exec inside the container. Any base image works
# as long as the shim lands at /usr/local/bin/sandbox-shim, and the donor tag
# matches the installed @cloudflare/sandbox version (1.0.3 today). Bump both
# together or `Files` fails with a protocol error at runtime.

FROM cloudflare/sandbox:1.0.3 AS shim

FROM node:22-slim

COPY --from=shim /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
RUN chmod +x /usr/local/bin/sandbox-shim

# Tools an agent expects to find: shell basics, git, ripgrep, python.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    jq \
    python3 \
    ripgrep \
  && rm -rf /var/lib/apt/lists/*

# Per-session workspaces live here; the Sandbox DO creates /workspace/<sessionId>.
RUN mkdir -p /workspace
WORKDIR /workspace

# The DO starts a command, not a service, so keep a shell alive as the default.
CMD ["sleep", "infinity"]
