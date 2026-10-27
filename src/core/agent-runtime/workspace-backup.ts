/**
 * Keeps a conversation's workspace in R2, because a container's disk is not durable.
 *
 * Cloudflare says it plainly: "when a Container instance goes to sleep, the next time it
 * starts, it uses a fresh disk from the container image". A user who leaves for an hour and
 * comes back finds the files gone, with nothing in the transcript to explain it.
 *
 * Snapshots would restore a whole disk, but they are tied to the image version — and this
 * product deploys often — and FUSE over R2 cannot run `npm install`. So the workspace is
 * copied out after a run and copied back before the next one: local disk for speed, R2 for
 * the fact that the files should still be there tomorrow.
 *
 * What is deliberately not copied: dependency and cache directories. They are rebuilt by
 * the command that needs them, they dwarf everything else, and restoring them would make
 * every wake slower than the install they save.
 */

/** Directories that are rebuilt on demand; copying them is a cost with no benefit. */
const SKIP_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.cache',
  '.npm',
  '.pnpm-store',
  '__pycache__',
  '.venv',
  'target',
  '.next',
  '.turbo',
]);

/** One conversation may keep this much; beyond it, the newest files win. Not a quota on
 * the container (that is separate), just on what is copied out. */
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/** A single file above this is skipped and reported, not silently dropped. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export interface BackupFile {
  path: string;
  size: number;
}

export interface BackupManifest {
  version: 1;
  savedAt: string;
  files: BackupFile[];
}

export interface SyncResult {
  files: number;
  bytes: number;
  skipped: string[];
  /** Why nothing was copied, when nothing was. Diagnostic, not logic. */
  reason?:
    | 'no-binding'
    | 'workspace-not-empty'
    | 'no-manifest'
    | 'restored'
    | 'restore-failed'
    | 'empty-workspace-kept-backup';
}

/** `workspaces/<conversation>/…`; one prefix per conversation, so removal can delete one. */
export function workspaceKey(sessionId: string, path: string): string {
  return `workspaces/${sessionId}/${path}`;
}

export function manifestKey(sessionId: string): string {
  return `workspaces/${sessionId}/manifest.json`;
}

export function skipDirectory(name: string): boolean {
  return SKIP_DIRECTORIES.has(name);
}

/** Joins a directory prefix and a child name without producing `//` or a leading `/`. */
export function joinPath(prefix: string, name: string): string {
  return prefix ? `${prefix}/${name}` : name;
}
