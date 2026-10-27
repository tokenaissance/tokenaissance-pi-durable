# Sandbox image for the Sandbox Durable Object.
#
# The SDK ships no image; it ships `sandbox-shim`, the Linux helper that `Files`,
# `S3Mount` and `DirectoryBackup` exec inside the container. Any base image works
# as long as the shim lands at /usr/local/bin/sandbox-shim, and the donor tag
# matches the installed @cloudflare/sandbox version (1.0.3 today). Bump both
# together or `Files` fails with a protocol error at runtime.
#
# Both bases are pinned by digest rather than tag on purpose. With a tag, every
# `wrangler dev` start resolves it against Docker Hub, and that anonymous token
# request is flaky here ("failed to fetch anonymous token: connection reset by
# peer"), which blocked local runs for minutes at a time. A digest that is
# already in the local image store needs no lookup.
#
# The donor image is amd64-only, which is why it is used as a source of a file
# rather than as the runtime base: the second stage keeps local arm64 dev working.
# Refresh a digest with:
#   docker pull cloudflare/sandbox:1.0.3 && docker inspect --format '{{index .RepoDigests 0}}' cloudflare/sandbox:1.0.3

FROM cloudflare/sandbox@sha256:fc1740c3cba26461f0ab1771287c84018ab2cca43a70ebb823087c85d780aaec AS shim

FROM node@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d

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

# The workspace root. One container serves one conversation, so there is no
# per-session subdirectory: the Sandbox DO pins every path inside /workspace.
RUN mkdir -p /workspace
WORKDIR /workspace

# The DO starts a command, not a service, so keep a shell alive as the default.
CMD ["sleep", "infinity"]
