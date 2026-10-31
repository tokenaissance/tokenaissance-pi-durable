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

/**
 * Where a restore stopped, so the next boot continues instead of re-walking.
 *
 * An object can die between two files of a restore, and the container that comes
 * back may already hold some of them. Without a marker the next boot re-runs the
 * whole manifest and overwrites whatever a later run wrote; with it, only the
 * entries that were never handled are visited.
 */
export interface RestoreWatermark {
  /** `savedAt` of the manifest being restored; another generation starts at zero. */
  savedAt: string;
  /** Manifest entries settled so far — written, absent, or left newer. */
  restored: number;
  /** Object key of the last settled entry, or null before the first one. */
  lastKey: string | null;
}

export interface SyncResult {
  files: number;
  bytes: number;
  skipped: string[];
  /**
   * Why nothing was copied, or which side of the restore failed, when it did.
   * Diagnostic, not logic.
   */
  reason?:
    | 'no-binding'
    | 'workspace-not-empty'
    | 'no-manifest'
    | 'restored'
    | 'restore-failed'
    | 'restore-list-failed'
    | 'empty-workspace-kept-backup'
    | 'collect-failed';
}

/** `workspaces/<userId>:<conversation>/…`; one prefix per conversation, so removal can delete one. */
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

/** The filesystem the backup needs; the Sandbox implements it over `Files`. */
export interface WorkspaceFs {
  list(path: string): Promise<Array<{ name: string; type: string }>>;
  read(path: string): Promise<Uint8Array>;
}

export interface CollectedFile extends BackupFile {
  body: Uint8Array;
}

/**
 * Walk the workspace and decide what is worth copying.
 *
 * Pure apart from the filesystem it is given: the skip rules and the caps are the part
 * that goes wrong quietly (a backup that silently dropped the work), so they are separated
 * from the R2 calls and tested directly.
 */
export async function collectWorkspace(
  fs: WorkspaceFs,
  options: { maxFileBytes?: number; maxTotalBytes?: number } = {}
): Promise<{
  files: CollectedFile[];
  bytes: number;
  skipped: string[];
  /**
   * False when a directory could not be listed, i.e. the walk saw less than the whole
   * workspace. An empty `files` array is then "could not look", not "nothing is there" —
   * the two are called the same thing on a container that is down.
   */
  walked: boolean;
}> {
  const maxFile = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotal = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const files: CollectedFile[] = [];
  const skipped: string[] = [];
  let bytes = 0;
  let walked = true;

  const walk = async (prefix: string): Promise<void> => {
    let entries: Array<{ name: string; type: string }>;
    try {
      entries = await fs.list(prefix || '.');
    } catch {
      // Unlistable is not empty. The caller decides; here it only stops descending.
      walked = false;
      return;
    }
    for (const entry of entries) {
      const path = joinPath(prefix, entry.name);
      if (entry.type === 'directory' || entry.type === 'dir') {
        if (skipDirectory(entry.name)) {
          skipped.push(`${path}/`);
          continue;
        }
        await walk(path);
        continue;
      }
      let body: Uint8Array;
      try {
        body = await fs.read(path);
      } catch {
        skipped.push(path);
        continue;
      }
      if (body.byteLength > maxFile) {
        skipped.push(`${path} (${Math.round(body.byteLength / 1024)} KB)`);
        continue;
      }
      if (bytes + body.byteLength > maxTotal) {
        skipped.push(`${path} (over the ${maxTotal / 1024 / 1024} MB total)`);
        continue;
      }
      files.push({ path, size: body.byteLength, body });
      bytes += body.byteLength;
    }
  };

  await walk('');
  return { files, bytes, skipped, walked };
}

/**
 * Path components of a workspace-relative path, in order: `a/b/c.txt` → `a`, `a/b`, `a/b/c.txt`.
 *
 * The guard has to check every component: a symlink in the middle of a path follows just as
 * well as one at the end, and `lstat` on the final path says nothing about its parents.
 */
export function pathComponents(path: string): string[] {
  const clean = path.replace(/^\/workspace\/?/, '').replace(/^\/+/, '');
  // `.` is a no-op component; `..` is refused before this ever runs.
  const parts = clean.split('/').filter((part) => part && part !== '.');
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

/** The types that make a path leave the workspace if anything follows them. */
export function escapingType(type: string): boolean {
  return type === 'symlink' || type === 'link';
}

/** Disk a workspace may use before new runs are refused (not before it is deleted). */
export const MAX_WORKSPACE_BYTES = 1024 * 1024 * 1024; // 1 GiB

/**
 * Whether a backup should overwrite the previous manifest.
 *
 * An empty workspace is usually "the container restarted and nothing has been restored yet",
 * not "the user deleted every file" — and writing the empty manifest then destroys the only
 * copy of the work. It happened once, on a run whose restore had failed silently.
 */
export function shouldWriteManifest(
  fileCount: number,
  hasExistingManifest: boolean
): boolean {
  return fileCount > 0 || !hasExistingManifest;
}

/**
 * The manifest index a restore resumes at, or 0 when the watermark cannot be trusted.
 *
 * Both halves of the marker have to agree: the key says which entry was last settled
 * and the count says how many. A manifest re-saved under the same timestamp, a count
 * past the end, or a key that is no longer in the manifest is a reason to restart
 * from zero — resuming from the wrong index skips files silently.
 */
export function resumeIndex(
  manifest: BackupManifest,
  watermark: RestoreWatermark | undefined,
  sessionId: string
): number {
  if (!watermark || watermark.savedAt !== manifest.savedAt) return 0;
  const count = Math.trunc(watermark.restored);
  if (!Number.isFinite(count) || count <= 0) return 0;
  if (count > manifest.files.length) return 0;
  const index = watermark.lastKey
    ? manifest.files.findIndex(
        (file) => workspaceKey(sessionId, file.path) === watermark.lastKey
      )
    : -1;
  return index >= 0 && index + 1 === count ? count : 0;
}

/**
 * Whether a path on disk is newer than the snapshot, so a restore must leave it alone.
 *
 * A file written after the backup was taken — by a run that followed a failed restore,
 * or by an earlier attempt of this restore — is the newer copy. Overwriting it would
 * lose exactly the work the restore exists to protect.
 */
export function newerThanBackup(
  modifiedAt: number | null,
  savedAt: string
): boolean {
  if (modifiedAt === null) return false;
  const backup = Date.parse(savedAt);
  return Number.isFinite(backup) && modifiedAt > backup;
}

/** `du -sb` output ("1234\t/workspace") → bytes; unparseable output reads as 0. */
export function parseDuBytes(output: string): number {
  const match = output.match(/(\d+)/);
  return match ? Number(match[1]) : 0;
}

/** Thrown from `submit` when the workspace is too large to keep working in. */
export class WorkspaceFullError extends Error {
  constructor(readonly bytes: number) {
    super(
      `The workspace is using ${Math.round(bytes / 1024 / 1024)} MB of its ${Math.round(
        MAX_WORKSPACE_BYTES / 1024 / 1024
      )} MB. Delete files to continue.`
    );
    this.name = 'WorkspaceFullError';
  }
}

/** Metadata a symlink check needs; `stat` follows a link, `lstat` does not. */
export interface PathEntry {
  type: string;
}

/**
 * The first path component that is a symlink, or null.
 *
 * A link in the middle of a path follows just as well as one at the end, so every component
 * is checked; `lstat` is used for exactly that reason. An entry that cannot be inspected is
 * skipped: a missing file is not an escape, it is a missing file.
 */
export async function findSymlink(
  path: string,
  lstat: (path: string) => Promise<PathEntry | null>
): Promise<string | null> {
  for (const component of pathComponents(path)) {
    const entry = await lstat(component).catch(() => null);
    if (entry && escapingType(entry.type)) return component;
  }
  return null;
}

/** Whether the workspace has grown past what a run may continue in. */
export function isWorkspaceFull(
  bytes: number,
  limit: number = MAX_WORKSPACE_BYTES
): boolean {
  return bytes > limit;
}
