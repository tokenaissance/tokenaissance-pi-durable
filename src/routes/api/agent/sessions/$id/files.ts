import { createFileRoute } from '@tanstack/react-router';
import { conversationBelongsTo } from '@/server/agent/session-gateway';

import { sandboxName } from '@/core/agent-runtime/addressing';
import type { Env } from '@/core/agent-runtime/env';
import { getAuth } from '@/core/auth';
import { envConfigs } from '@/config';
import { respData, respErr, respJson } from '@/lib/resp';
import {
  WORKSPACE_DOWNLOAD_MAX_BYTES,
  WORKSPACE_MAX_ENTRIES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  WORKSPACE_PREVIEW_TYPES,
  WORKSPACE_UPLOAD_MAX_BYTES,
  workspaceExtension,
  workspaceQuotaBytes,
  workspaceQuotaMessage,
  type WorkspaceEntry,
  type WorkspaceListing,
} from '@/lib/workspace-files';

/**
 * A conversation's workspace: its directory tree, one file's bytes, and an upload.
 *
 * The transcript must not render a PNG's bytes as text, the browser needs the bytes as
 * an image, and the reader needs to see the files the agent wrote at all. This route is
 * that narrow path, and it does three things:
 *
 *   GET ?dir=<path>          → a JSON listing of that directory
 *   GET ?path=<path>         → the file's bytes, inline for a raster image
 *   GET ?path=<path>&download=1 → the same bytes, always as an attachment
 *   PUT ?path=<path>         → the request body becomes that file (quota-checked)
 *
 * Signed in and owned only, paths pinned inside `/workspace` by the Sandbox object,
 * no recursion, capped on entries, on bytes and on the conversation's total quota.
 * The Sandbox object owns the container and its path checks; this route never composes
 * a filesystem path of its own — it passes the workspace-relative path back and the
 * object normalises or refuses it.
 *
 * A conversation id is a per-user integer, so the id alone proves nothing: the route
 * asks the caller's own session object whether the conversation is in its list, and a
 * foreign or unknown id answers the same 404.
 *
 * The workspace is the container's `/workspace`, full stop: one container per
 * conversation, no `/workspace/<sessionId>` subdirectory. (The M2 drawing still shows
 * the older, per-session-directory granularity; `src/core/agent-runtime/sandbox.ts` is
 * what the code does.)
 */

/** How many entry sizes one listing asks for at a time. */
const STAT_CONCURRENCY = 6;

/** What this route uses from the Sandbox Durable Object; every path is pinned there. */
export interface WorkspaceSandbox {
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
  /** Present on the real object; optional so a read-only test double is enough. */
  writeFile?(
    sessionId: string,
    path: string,
    content: Uint8Array
  ): Promise<void>;
  /** Copy the conversation's R2 backup back onto a cold container. */
  syncDown?(workspaceName: string): Promise<WorkspaceSyncResult>;
  /** Bytes the container's `/workspace` occupies, for the upload quota. */
  workspaceBytes?(workspaceName: string): Promise<number>;
}

/** The part of the Sandbox's `SyncResult` the route reads. */
export interface WorkspaceSyncResult {
  files: number;
  bytes: number;
  skipped?: string[];
  reason?: string;
}

/**
 * Restore reasons that mean "the files exist but this read could not reach them".
 *
 * `no-manifest` and `no-binding` are not failures: a conversation that never wrote a
 * file has no manifest, and a deployment without R2 has nothing to restore from. A
 * warm workspace (`workspace-not-empty`) is already the thing the caller wants to read.
 * The two below are the cases where an empty listing would be a lie.
 */
const RESTORE_FAILURES = new Set(['restore-failed', 'restore-list-failed']);

function sandboxFor(
  userId: string,
  sessionId: string
): WorkspaceSandbox | null {
  const env = (globalThis as { __CF_ENV__?: Env }).__CF_ENV__;
  if (!env?.SANDBOX) return null;
  // One container per conversation, named with the *caller's* user id: pi counts
  // conversations per user, so a bare "7" is every user's seventh conversation.
  // The namespace comes from the session, never from the request, so asking for
  // someone else's conversation id addresses the caller's own container — which
  // the ownership check below has already refused to serve.
  return env.SANDBOX.getByName(
    sandboxName(userId, sessionId)
  ) as unknown as WorkspaceSandbox;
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

/**
 * Read at most `maxBytes`, counting what actually arrives.
 *
 * `Content-Length` is a claim by the client: a chunked request has none, and a
 * declared one can be smaller than the body. The quota is decided on this count,
 * and the declared header is only an early refusal that saves buffering a body we
 * were always going to reject.
 */
export async function readBodyAtMost(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<
  | { ok: true; bytes: Uint8Array }
  | { ok: false; bytes: number; maxBytes: number }
> {
  if (!body) return { ok: true, bytes: new Uint8Array() };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return { ok: false, bytes: size, maxBytes };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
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
  sandbox: WorkspaceSandbox,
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
  sandbox: WorkspaceSandbox,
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
  sandbox: WorkspaceSandbox,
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

/** The 500 for a restore that could not read the backup, carrying its reason. */
function restoreFailed(result: WorkspaceSyncResult): Response {
  const reason = result.reason ?? 'restore-failed';
  return respJson(
    -1,
    `The workspace could not be restored (${reason}). Its files are still in the backup; retry in a moment.`,
    { reason, files: result.files, bytes: result.bytes },
    { status: 500 }
  );
}

/**
 * Bring a cold workspace back from R2 before this request reads it.
 *
 * The restore itself resumes from the watermark the Sandbox object persists for a
 * half-finished copy (see `Sandbox.syncDown`); the route's only job is to wait for it
 * and to fail the read loudly when it did not work, because an empty directory would
 * otherwise be indistinguishable from "the backup could not be read".
 */
async function restoreBeforeRead(
  sandbox: WorkspaceSandbox,
  workspaceName: string
): Promise<Response | null> {
  if (!sandbox.syncDown) return null;
  let result: WorkspaceSyncResult;
  try {
    result = await sandbox.syncDown(workspaceName);
  } catch (error) {
    return restoreFailed({
      files: 0,
      bytes: 0,
      reason: 'restore-failed',
      skipped: [error instanceof Error ? error.message : String(error)],
    });
  }
  if (result.reason && RESTORE_FAILURES.has(result.reason)) {
    return restoreFailed(result);
  }
  return null;
}

/**
 * One upload.
 *
 * The quota is checked twice on purpose: the declared size is refused before the
 * body is buffered when it is already over budget, and the body is counted as it
 * arrives so a missing or lying `Content-Length` cannot get past the same check.
 * Nothing is written until the whole body fits.
 */
async function uploadOne(
  sandbox: WorkspaceSandbox,
  sessionId: string,
  workspaceName: string,
  path: string,
  body: ReadableStream<Uint8Array> | null,
  declaredBytes: number,
  quota: number
): Promise<Response> {
  if (!path || path === '.' || path === '/') {
    return respErr('A file path is required', { status: 400 });
  }
  if (!sandbox.writeFile) {
    return respErr('Uploads are not supported by this deployment', {
      status: 501,
    });
  }

  // The container's own measure, not a sum of what this route remembers: the agent
  // writes too, and a sum kept here would drift on the first `bash` command.
  let used = 0;
  try {
    used =
      (sandbox.workspaceBytes
        ? await sandbox.workspaceBytes(workspaceName)
        : 0) ?? 0;
  } catch {
    // Unmeasurable is not empty, but refusing every upload because `du` failed is a
    // worse answer than enforcing the body cap alone.
    used = 0;
  }

  if (used >= quota) {
    return respJson(
      -1,
      workspaceQuotaMessage(used, quota),
      { reason: 'workspace_full', used, limit: quota },
      { status: 413 }
    );
  }

  const remaining = Math.max(0, quota - used);
  const maxBody = Math.min(remaining, WORKSPACE_UPLOAD_MAX_BYTES);
  // An early refusal for the declared size; it is not the decision.
  if (declaredBytes > maxBody) {
    return uploadTooLarge(used, quota, remaining, maxBody, declaredBytes);
  }

  const read = await readBodyAtMost(body, maxBody);
  if (!read.ok) {
    return uploadTooLarge(used, quota, remaining, maxBody, read.bytes);
  }

  await sandbox.writeFile(sessionId, path, read.bytes);
  return respData({
    path,
    size: read.bytes.byteLength,
    used: used + read.bytes.byteLength,
    limit: quota,
  });
}

/** The 413 for an upload the quota (or the single-file cap) cannot take. */
function uploadTooLarge(
  used: number,
  quota: number,
  remaining: number,
  maxBody: number,
  bytes: number
): Response {
  // `workspace_full` is the action the panel already knows: delete files. A body over
  // the per-request cap but under the quota is a different action: send a smaller file.
  const quotaBound = remaining <= WORKSPACE_UPLOAD_MAX_BYTES;
  return respJson(
    -1,
    quotaBound
      ? workspaceQuotaMessage(used, quota)
      : `An upload may be at most ${Math.round(maxBody / 1024 / 1024)} MB.`,
    quotaBound
      ? { reason: 'workspace_full', used, limit: quota, incoming: bytes }
      : { reason: 'file_too_large', maxBytes: maxBody, incoming: bytes },
    { status: 413 }
  );
}

/** Everything a request needs, injected so the decisions are testable without a DO. */
export interface WorkspaceRequestInput {
  method: string;
  url: URL;
  body: ReadableStream<Uint8Array> | null;
  headers: Headers;
  userId: string;
  sessionId: string;
  /** Whether the conversation is in the caller's own session list. */
  ownsConversation(): Promise<boolean>;
  /** Only called after ownership is established. */
  openSandbox(): WorkspaceSandbox | null;
  /** Per-conversation byte quota; defaults to the compiled-in cap. */
  quotaBytes?: number;
}

/**
 * The route's decisions, without auth or bindings.
 *
 * Ownership comes first, and the sandbox is not even opened for a conversation the
 * caller does not own: that is what keeps a foreign id from starting a container,
 * reading a backup, or learning whether either exists.
 */
export async function serveWorkspaceRequest(
  input: WorkspaceRequestInput
): Promise<Response> {
  let owned: boolean;
  try {
    owned = await input.ownsConversation();
  } catch (error) {
    return respErr(
      error instanceof Error
        ? error.message
        : 'Unable to verify the conversation',
      { status: 500 }
    );
  }
  if (!owned) {
    // The same answer for "never existed" and "someone else's": a 403 whose message
    // differs would confirm the id is real.
    return respJson(
      -1,
      'Conversation not found',
      { reason: 'not_found' },
      { status: 404 }
    );
  }

  const sandbox = input.openSandbox();
  if (!sandbox) {
    return respErr('Sandbox is not configured', { status: 500 });
  }

  const workspaceName = sandboxName(input.userId, input.sessionId);
  const quota = workspaceQuotaBytes(
    input.quotaBytes ?? envConfigs.agent_workspace_max_bytes
  );

  if (input.method === 'PUT') {
    const path = workspacePathParam(input.url.searchParams.get('path') ?? '');
    if (path === null) return respErr('Invalid path', { status: 400 });
    // An upload is a write: on a cold container it must land on top of the backup,
    // not on an empty disk that would then look warm and suppress the next restore.
    const failed = await restoreBeforeRead(sandbox, workspaceName);
    if (failed) return failed;
    return uploadOne(
      sandbox,
      input.sessionId,
      workspaceName,
      path,
      input.body,
      Number(input.headers.get('content-length') ?? 0),
      quota
    );
  }

  // `dir` is presence, not value: `?dir=` is the workspace root, which is a real
  // directory, so an empty string cannot double as "no listing requested".
  const listing = input.url.searchParams.has('dir');
  if (listing) {
    const dir = workspacePathParam(input.url.searchParams.get('dir') ?? '');
    if (dir === null) return respErr('Invalid path', { status: 400 });
    const failed = await restoreBeforeRead(sandbox, workspaceName);
    if (failed) return failed;
    return listDirectory(sandbox, input.sessionId, dir);
  }

  const path = workspacePathParam(input.url.searchParams.get('path') ?? '');
  if (path === null) return respErr('Invalid path', { status: 400 });
  const restored = await restoreBeforeRead(sandbox, workspaceName);
  if (restored) return restored;
  return readOne(
    sandbox,
    input.sessionId,
    path,
    input.url.searchParams.get('download') === '1'
  );
}

async function handleRequest({
  request,
  params,
}: {
  request: Request;
  params: { id: string };
}) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session?.user) return respErr('Unauthorized');

  try {
    return await serveWorkspaceRequest({
      method: request.method,
      url: new URL(request.url),
      body: request.body,
      headers: request.headers,
      userId: session.user.id,
      sessionId: params.id,
      // Ownership is structural *only after this check*: the container and the R2
      // prefix are named `<userId>:<conversationId>`, so the id alone cannot select
      // another user's workspace — but a foreign id still must answer 404 rather
      // than start a container and report an empty listing as if it were the truth.
      ownsConversation: () => conversationBelongsTo(session.user.id, params.id),
      openSandbox: () => sandboxFor(session.user.id, params.id),
    });
  } catch (error) {
    return respErr(
      error instanceof Error ? error.message : 'Failed to read the workspace',
      { status: 500 }
    );
  }
}

export const Route = createFileRoute('/api/agent/sessions/$id/files')({
  server: {
    handlers: {
      GET: handleRequest,
      PUT: handleRequest,
    },
  },
});
