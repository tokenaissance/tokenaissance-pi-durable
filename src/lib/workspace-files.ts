/**
 * The conversation workspace's contract, shared by the API route and the browser panel.
 *
 * Caps and file-type rules live here so the panel refuses the same file the route would
 * refuse — a download link that opens a JSON error page is worse than no link at all —
 * and so a size cap has one number instead of two that drift.
 *
 * Client-safe on purpose: nothing here imports the server, the database, or a container.
 */

/**
 * Inline previews are what the transcript renders: keep them small.
 *
 * The Sandbox object's read has no range support, so the whole file is one buffer on
 * both sides of the wire; this is the size that can be inlined without the answer
 * stalling behind it.
 */
export const WORKSPACE_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;

/**
 * A download is a deliberate action, so it may be larger — but not unbounded: the
 * Worker reads the file into memory, and the container's disk is the user's own.
 */
export const WORKSPACE_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;

/**
 * How many bytes one conversation's workspace may hold in total.
 *
 * This is a quota on what the route itself may add, not on what the agent writes:
 * the agent's own ceiling is `MAX_WORKSPACE_BYTES` (1 GiB) in the sandbox and is
 * checked before a run. 50 MiB matches `MAX_TOTAL_BYTES`, the amount a backup
 * copies out, so a workspace that stays inside this quota is fully recoverable.
 * `AGENT_WORKSPACE_MAX_BYTES` overrides it for a deployment.
 */
export const WORKSPACE_TOTAL_MAX_BYTES = 50 * 1024 * 1024;

/**
 * The largest single file an upload may carry.
 *
 * One entry buffers in the Worker before it reaches the container, so it is well
 * under the quota: a 50 MiB body on a Worker with a 128 MiB isolate is how a quota
 * turns into an out-of-memory 500.
 */
export const WORKSPACE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

/** The quota in bytes: a positive override, or the built-in default. */
export function workspaceQuotaBytes(value?: string | number | null): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : WORKSPACE_TOTAL_MAX_BYTES;
}

/** The reason a 413 gives: it carries the numbers the panel needs to act on. */
export function workspaceQuotaMessage(used: number, limit: number): string {
  return `This conversation's workspace is using ${formatBytes(used)} of its ${formatBytes(
    limit
  )} quota. Delete files to upload more.`;
}

/**
 * One directory returns at most this many entries.
 *
 * The browser is a reading aid, not a file manager: deeper folders have their own
 * listing, and every file entry costs a `stat` on the container. A truncated listing
 * says so rather than pretending the directory ended.
 */
export const WORKSPACE_MAX_ENTRIES = 100;

/**
 * The types that can be shown in the page instead of downloaded.
 *
 * Raster only, and no SVG: an SVG is a document that can carry script, and serving one
 * inline would execute it on this origin. It downloads like any other file.
 */
export const WORKSPACE_PREVIEW_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
};

export type WorkspaceEntryKind = 'dir' | 'file' | 'other';

/** One row of a directory listing. `path` is workspace-relative. */
export interface WorkspaceEntry {
  name: string;
  path: string;
  kind: WorkspaceEntryKind;
  /** Bytes, for regular files only — and absent when the container would not say. */
  size?: number;
}

/** One directory's entries, as the panel consumes them. */
export interface WorkspaceListing {
  /** The directory this listing is for; empty string is the workspace root. */
  path: string;
  entries: WorkspaceEntry[];
  /** True when the directory holds more entries than the cap allows returning. */
  truncated: boolean;
}

/** A path's extension, lowercased, with no dot; empty string when it has none. */
export function workspaceExtension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Whether the browser can show this file inline. */
export function isWorkspacePreviewImage(path: string): boolean {
  return workspaceExtension(path) in WORKSPACE_PREVIEW_TYPES;
}

/** The listing URL for one directory under the conversation's workspace. */
export function workspaceListUrl(sessionId: string, dir: string): string {
  return `/api/agent/sessions/${encodeURIComponent(sessionId)}/files?dir=${encodeURIComponent(dir)}`;
}

/** One file's bytes: inline for a preview, an attachment when `download` is set. */
export function workspaceFileUrl(
  sessionId: string,
  path: string,
  options: { download?: boolean } = {}
): string {
  const query = `path=${encodeURIComponent(path)}`;
  return `/api/agent/sessions/${encodeURIComponent(sessionId)}/files?${query}${
    options.download ? '&download=1' : ''
  }`;
}

/** Bytes as the row shows them: "812 B", "4.2 KB", "1.5 MB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  // One decimal is precision nobody needs above 10 units, and "1023.9 KB" is a lie
  // about the size that a rounding to "1 MB" avoids.
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
