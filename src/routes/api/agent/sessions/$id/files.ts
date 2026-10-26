import { createFileRoute } from '@tanstack/react-router';

import type { Env } from '@/core/agent-runtime/env';
import { getAuth } from '@/core/auth';
import { respErr } from '@/lib/resp';

/**
 * One file from a conversation's workspace, for preview.
 *
 * The transcript must not render a PNG's bytes as text, and the browser needs the
 * bytes as an image. This is the narrow path that hands them over: signed-in owner
 * only, path pinned inside `/workspace/<sessionId>` by the Sandbox object, raster
 * formats only (no SVG — it is a script carrier), and a hard size cap.
 *
 * The Sandbox object owns the container and its path checks; this route never
 * composes a filesystem path of its own.
 */
const MAX_BYTES = 5 * 1024 * 1024;

const TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
};

interface SandboxFileReader {
  readFile(
    sessionId: string,
    path: string
  ): Promise<{ body: Uint8Array; size: number }>;
}

function sandboxFor(sessionId: string): SandboxFileReader | null {
  const env = (globalThis as { __CF_ENV__?: Env }).__CF_ENV__;
  if (!env?.SANDBOX) return null;
  // One container per conversation: the id in the path *is* the container.
  return env.SANDBOX.getByName(sessionId) as unknown as SandboxFileReader;
}

async function GET({
  request,
  params,
}: {
  request: Request;
  params: { id: string };
}) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session?.user) return respErr('Unauthorized');

  const path = new URL(request.url).searchParams.get('path') ?? '';
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  const type = TYPES[extension];
  if (!type) return respErr('Unsupported file type');

  const sandbox = sandboxFor(params.id);
  if (!sandbox) return respErr('Sandbox is not configured');

  try {
    const file = await sandbox.readFile(params.id, path);
    if (file.size > MAX_BYTES) return respErr('File is too large to preview');
    return new Response(file.body.slice().buffer as ArrayBuffer, {
      headers: {
        'content-type': type,
        'content-length': String(file.size),
        // Not cacheable: the file behind this URL is mutable (the agent may rewrite
        // it) and removable (removing the conversation deletes it). A 60-second
        // max-age made a deleted image keep rendering, which is worse than a refetch.
        'cache-control': 'private, no-store',
        'content-security-policy': "default-src 'none'; sandbox",
      },
    });
  } catch {
    // A missing file is the common case (a path that was never written); the
    // client falls back to the text note.
    return respErr('File not found');
  }
}

export const Route = createFileRoute('/api/agent/sessions/$id/files')({
  server: { handlers: { GET } },
});
