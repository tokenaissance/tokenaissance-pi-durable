import { createFileRoute } from '@tanstack/react-router';

import { sandboxName } from '@/core/agent-runtime/addressing';
import type { Env } from '@/core/agent-runtime/env';
import { getAuth } from '@/core/auth';
import { respData, respErr } from '@/lib/resp';
import {
  WORKSPACE_DOWNLOAD_MAX_BYTES,
  WORKSPACE_MAX_ENTRIES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  WORKSPACE_PREVIEW_TYPES,
  workspaceExtension,
  type WorkspaceEntry,
  type WorkspaceListing,
} from '@/lib/workspace-files';

/**
 * A conversation's workspace: its directory tree, and one file's bytes.
 *
 * The transcript must not render a PNG's bytes as text, the browser needs the bytes as
 * an image, and the reader needs to see the files the agent wrote at all. This route is
 * that narrow path, and it does two things:
 *
 *   GET ?dir=<path>          → a JSON listing of that directory
 *   GET ?path=<path>         → the file's bytes, inline for a raster image
 *   GET ?path=<path>&download=1 → the same bytes, always as an attachment
 *
 * Signed in only, paths pinned inside `/workspace` by the Sandbox object, no recursion,
 * capped on entries and on bytes. The Sandbox object owns the container and its path
 * checks; this route never composes a filesystem path of its own — it passes the
 * workspace-relative path back and the object normalises or refuses it.
 *
 * The workspace is the container's `/workspace`, full stop: one container per
 * conversation, no `/workspace/<sessionId>` subdirectory. (The M2 drawing still shows
 * the older, per-session-directory granularity; `src/core/agent-runtime/sandbox.ts` is
 * what the code does.)
 */

/** How many entry sizes one listing asks for at a time. */
const STAT_CONCURRENCY = 6;

/** What this route uses from the Sandbox Durable Object; every path is pinned there. */
interface SandboxFiles {
  readFile(
    sessionId: string,
    path: string
  ): Promise<{ body: Uint8Array; size: number }>;
  stat(
    sessionId: string,
    path: string
  ): Promise<{ type: string; size: number }>;
  readDirectory(
    sessionId: string,
    path: string
  ): Promise<Array<{ name: string; type: string }>>;
}

function sandboxFor(userId: string, sessionId: string): SandboxFiles | null {
  const env = (globalThis as { __CF_ENV__?: Env }).__CF_ENV__;
  if (!env?.SANDBOX) return null;
  // One container per conversation, named with the *caller's* user id: pi counts
  // conversations per user, so a bare "7" is every user's seventh conversation.
  // The namespace comes from the session, never from the request, so asking for
  // someone else's conversation id addresses the caller's own container — which
  // is empty unless they have that conversation.
  return env.SANDBOX.getByName(
    sandboxName(userId, sessionId)
  ) as unknown as SandboxFiles;
}

/**
 * A path from the query string, or null when it cannot be one.
 *
 * Input hygiene, not the boundary: `Sandbox.workspacePath` still normalises and
 * refuses an escape, and the Sandbox refuses a symlink. What this rejects is what no
 * client should send — a NUL, a backslash, a control character, an overlong value, a
 * `..` segment — so the answer is a 400 instead of an error about a path the user
 * never typed.
 */
export function workspacePathParam(value: string): string | null {
  if (value.length > 1024) return null;
  // NUL terminates a C string, `\` separates on a Windows host, and a control
  // character has no place in a header or a filename.
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  if (value.split('/').some((segment) => segment === '..')) return null;
  return value;
}

/** A workspace-relative path, without a trailing slash. */
function childPath(dir: string, name: string): string {
  const base = dir.replace(/\/+$/, '');
  return base ? `${base}/${name}` : name;
}

function directoryKind(type: string): WorkspaceEntry['kind'] {
  if (type === 'directory') return 'dir';
  if (type === 'file') return 'file';
  // A symlink, socket or device: shown so the directory is not lying about its
  // contents, but not offered for preview or download — the object refuses to follow
  // a symlink, and "click to open" on one would be a dead link.
  return 'other';
}

/** Directories first, then by name; a codepoint compare, so the order is stable. */
function byDirectoryThenName(
  a: { name: string; type: string },
  b: { name: string; type: string }
) {
  const aDir = a.type === 'directory';
  const bDir = b.type === 'directory';
  if (aDir !== bDir) return aDir ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * One `stat` per file, for the size the row shows.
 *
 * A failure is not a failed listing: the file may have been deleted between the
 * directory read and this call, or be a symlink (which the object refuses to stat
 * through). It renders without a size instead.
 */
async function sizesOf(
  sandbox: SandboxFiles,
  sessionId: string,
  paths: string[]
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= paths.length) return;
      const path = paths[index];
      try {
        const info = await sandbox.stat(sessionId, path);
        sizes.set(path, Number(info.size));
      } catch {
        // No size for this row; the listing is still true.
      }
    }
  };
  const workers = Math.min(STAT_CONCURRENCY, paths.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return sizes;
}

/** One directory's entries, without recursing and without leaving the workspace. */
async function listDirectory(
  sandbox: SandboxFiles,
  sessionId: string,
  dir: string
) {
  let entries: Array<{ name: string; type: string }>;
  try {
    // `.` is the workspace root: the object resolves it through `workspacePath`, so
    // the route still never builds an absolute path.
    entries = await sandbox.readDirectory(sessionId, dir || '.');
  } catch (error) {
    // A missing directory and a container that will not start are both "the panel
    // cannot show this"; the panel says which one from the message.
    return respErr(error instanceof Error ? error.message : 'Unable to list');
  }

  const ordered = [...entries].sort(byDirectoryThenName);
  const listed = ordered.slice(0, WORKSPACE_MAX_ENTRIES);
  const files = listed
    .filter((entry) => entry.type === 'file')
    .map((entry) => childPath(dir, entry.name));
  const sizes = await sizesOf(sandbox, sessionId, files);

  const listing: WorkspaceListing = {
    path: dir,
    entries: listed.map((entry) => {
      const path = childPath(dir, entry.name);
      const size = sizes.get(path);
      return {
        name: entry.name,
        path,
        kind: directoryKind(entry.type),
        // Absent rather than zero: the panel renders "no size" differently from "0 B".
        ...(size === undefined ? {} : { size }),
      };
    }),
    truncated: ordered.length > listed.length,
  };
  return respData(listing);
}

/**
 * A filename safe to put in a header: no quotes, no separators, no control characters.
 *
 * The fallback name is ASCII-only; `filename*` carries the real one, so a Chinese or
 * accented name survives the download without breaking the header.
 */
function attachmentName(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1) || 'file';
  return (
    base
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\/]/g, '_')
      .slice(0, 120) || 'file'
  );
}

function contentDisposition(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1) || 'file';
  // `filename*` is RFC 5987: percent-encoded UTF-8, unquoted. `encodeURIComponent`
  // leaves `'` alone, which would end the value's charset/language part early.
  const encoded = encodeURIComponent(base).replace(/'/g, '%27');
  return `attachment; filename="${attachmentName(path)}"; filename*=UTF-8''${encoded}`;
}

/** One file's bytes: inline when it is a raster image, otherwise an attachment. */
async function readOne(
  sandbox: SandboxFiles,
  sessionId: string,
  path: string,
  download: boolean
) {
  if (!path) return respErr('Missing path');

  const preview = download
    ? undefined
    : WORKSPACE_PREVIEW_TYPES[workspaceExtension(path)];
  const cap = preview
    ? WORKSPACE_PREVIEW_MAX_BYTES
    : WORKSPACE_DOWNLOAD_MAX_BYTES;

  try {
    // Size before bytes: the object's read has no early stop, so a 900 MB file would
    // otherwise be buffered whole — on the container, across the RPC, and in the
    // Worker — only to be refused afterwards.
    const info = await sandbox.stat(sessionId, path);
    if (Number(info.size) > cap) return respErr(tooLarge(preview));
  } catch {
    // Missing, or a symlink (which the object refuses to follow). Both read as "no
    // such file" to a browser, and the panel offers the directory instead.
    return respErr('File not found');
  }

  try {
    const file = await sandbox.readFile(sessionId, path);
    if (file.size > cap) return respErr(tooLarge(preview));
    const headers: Record<string, string> = {
      // Not cacheable: the file behind this URL is mutable (the agent may rewrite it)
      // and removable (removing the conversation deletes it). A 60-second max-age made
      // a deleted image keep rendering, which is worse than a refetch.
      'cache-control': 'private, no-store',
      'content-length': String(file.size),
      // The file is user-visible content from a container; never let a browser sniff
      // it into something executable, and sandbox anything it does render.
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
    };
    if (preview) {
      headers['content-type'] = preview;
    } else {
      headers['content-type'] = 'application/octet-stream';
      headers['content-disposition'] = contentDisposition(path);
    }
    return new Response(file.body.slice().buffer as ArrayBuffer, { headers });
  } catch {
    // A missing file is the common case (a path that was never written); the client
    // falls back to the text note.
    return respErr('File not found');
  }
}

function tooLarge(preview: string | undefined): string {
  return preview
    ? 'File is too large to preview'
    : 'File is too large to download';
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
  // Ownership is structural: the container is named `<userId>:<conversationId>` and
  // the user id comes from this session, so a request for a conversation id that is
  // not the caller's addresses the caller's own namespace and finds nothing there.
  // That replaced a note which claimed the id was a UUID only its owner could see —
  // it is a small integer, and every user has the same one.

  const url = new URL(request.url);
  // `dir` is presence, not value: `?dir=` is the workspace root, which is a real
  // directory, so an empty string cannot double as "no listing requested".
  const listing = url.searchParams.has('dir');

  const sandbox = sandboxFor(session.user.id, params.id);
  if (!sandbox) return respErr('Sandbox is not configured');

  if (listing) {
    const dir = workspacePathParam(url.searchParams.get('dir') ?? '');
    if (dir === null) return respErr('Invalid path', { status: 400 });
    return listDirectory(sandbox, params.id, dir);
  }
  const path = workspacePathParam(url.searchParams.get('path') ?? '');
  if (path === null) return respErr('Invalid path', { status: 400 });
  return readOne(
    sandbox,
    params.id,
    path,
    url.searchParams.get('download') === '1'
  );
}

export const Route = createFileRoute('/api/agent/sessions/$id/files')({
  server: { handlers: { GET } },
});
