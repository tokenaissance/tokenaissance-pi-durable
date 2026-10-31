/**
 * The second half of a conversation's backup: files that exist only in the
 * SQLite workspace.
 *
 * Layer: Frameworks & Drivers.
 *
 * In phase 1 the tools write to the SQLite workspace while `bash` still writes to
 * the container. `Sandbox.syncUp` owns the container's copy (and rewrites the
 * manifest from its own walk); this pass runs after it and appends the workspace
 * paths the manifest does not already name. It never shrinks the manifest and
 * never overwrites a path the container listed — `bash` may have the newer copy,
 * and the container is the side a rollback reads first.
 *
 * The union is what makes the flag an honest rollback: with `exported:<name>`
 * newer than the last run, flipping the flag off and rolling the image back
 * still leaves every file in R2, and the old code's `syncDown` restores them.
 *
 * Key layout and caps are `workspace-backup.ts`'s:
 *
 *   workspaces/<name>/manifest.json   the rewritten union
 *   workspaces/<name>/<path>          bodies of the added entries only
 *
 * `savedAt` is kept when a manifest exists: it stamps the container walk that
 * produced those entries, and re-stamping a union that was not fully re-uploaded
 * would tell a restore that every old copy is newer than the backup.
 */

import {
  collectWorkspace,
  manifestKey,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  workspaceKey,
  type BackupFile,
  type BackupManifest,
} from './workspace-backup';

/** Root the file tools see (see `workspace.ts`). */
export const WORKSPACE_ROOT = '/workspace';

/** One entry as `WorkspaceFilesystem.readdir` reports it. */
export interface ExportEntry {
  name: string;
  type?: string;
  isDirectory?: boolean;
  isFile?: boolean;
}

/** The part of the workspace filesystem the walk needs. */
export interface ExportFs {
  readdir(path: string): Promise<ExportEntry[]>;
  readFile(path: string): Promise<ReadableStream<Uint8Array> | string>;
}

/** The part of an R2 bucket an export reads and writes. */
export interface ExportBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string | Uint8Array): Promise<unknown>;
}

/** Durable key/value for the `exported:` proof-of-run marker. */
export interface ExportStorage {
  put(key: string, value: unknown): Promise<void>;
}

export type ExportReason =
  | 'exported'
  | 'nothing-to-add'
  | 'no-binding'
  | 'collect-failed'
  | 'manifest-unreadable';

export interface ExportResult {
  /** Workspace-only entries added by this pass. */
  files: number;
  /** Bytes those entries added. */
  bytes: number;
  /** Paths the walk could not copy, why. */
  skipped: string[];
  /** Entries in the manifest after the pass. */
  manifestFiles: number;
  reason: ExportReason;
}

export interface ExportOptions {
  /** Conversation name: the `workspaces/<name>/` prefix. */
  name: string;
  bucket?: ExportBucket;
  fs: ExportFs;
  storage?: ExportStorage;
  root?: string;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  now?: () => number;
}

export function exportedKey(name: string): string {
  return `exported:${name}`;
}

/** Whether a read failed because the path (or the root) does not exist. */
function missing(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; message?: unknown };
  if (candidate.code === 'ENOENT') return true;
  return (
    typeof candidate.message === 'string' &&
    /\bENOENT\b|no such (?:file|path|directory)/i.test(candidate.message)
  );
}

/** A `ReadableStream | string` read as bytes. */
async function bytesOf(
  value: ReadableStream<Uint8Array> | string
): Promise<Uint8Array> {
  if (typeof value === 'string') return new TextEncoder().encode(value);
  return new Uint8Array(await new Response(value).arrayBuffer());
}

/**
 * Append the workspace's files to the conversation's existing backup.
 *
 * Never throws for a deployment or a conversation that has nothing to do: no
 * bucket, an unlistable workspace or an unreadable manifest each return a
 * reason. An entry the container already names is left alone in both places —
 * manifest and R2 body — because the container may have written it after the
 * workspace did.
 */
export async function exportWorkspace(
  options: ExportOptions
): Promise<ExportResult> {
  const name = options.name;
  const root = options.root ?? WORKSPACE_ROOT;
  const skipped: string[] = [];
  const noOp = (reason: ExportReason, manifestFiles = 0): ExportResult => ({
    files: 0,
    bytes: 0,
    skipped,
    manifestFiles,
    reason,
  });

  if (!options.bucket) return noOp('no-binding');
  const bucket = options.bucket;

  // What `syncUp` just wrote, if anything. A malformed manifest is not "no
  // manifest": without its paths there is no way to tell a container path from
  // a workspace one, and writing over it would overwrite the container's copy.
  let existing: BackupManifest | undefined;
  const current = await bucket.get(manifestKey(name));
  if (current) {
    try {
      const parsed = JSON.parse(await current.text()) as BackupManifest;
      if (parsed?.version !== 1 || !Array.isArray(parsed.files)) {
        return noOp('manifest-unreadable');
      }
      existing = parsed;
    } catch {
      return noOp('manifest-unreadable');
    }
  }
  const manifestFiles = existing?.files.length ?? 0;

  const collected = await collectWorkspace(
    {
      list: async (prefix) => {
        // `collectWorkspace` passes `.` for the root; the workspace API wants
        // the root's own path.
        const relative = prefix === '.' ? '' : prefix;
        const directory = relative ? `${root}/${relative}` : root;
        let entries: ExportEntry[];
        try {
          entries = await options.fs.readdir(directory);
        } catch (error) {
          // A workspace that has never held a file has no `/workspace` directory
          // yet; an empty root is the truth, not a failed walk.
          if (!relative && missing(error)) return [];
          throw error;
        }
        return entries.map((entry) => ({
          name: entry.name,
          type:
            entry.isDirectory || entry.type === 'directory'
              ? 'directory'
              : 'file',
        }));
      },
      read: async (path) =>
        bytesOf(await options.fs.readFile(`${root}/${path}`)),
    },
    {
      maxFileBytes: options.maxFileBytes ?? MAX_FILE_BYTES,
      maxTotalBytes: options.maxTotalBytes ?? MAX_TOTAL_BYTES,
    }
  );
  skipped.push(...collected.skipped);

  if (!collected.walked) {
    // A partial walk cannot be appended honestly: a directory that failed to
    // list is "could not look", not "nothing is there", and writing the union
    // then would record a pass nobody could rely on.
    return noOp('collect-failed', manifestFiles);
  }

  const known = new Set((existing?.files ?? []).map((file) => file.path));
  const added: BackupFile[] = [];
  let bytes = 0;
  for (const file of collected.files) {
    // The container listed it first: its copy wins, in the manifest and in R2.
    if (known.has(file.path)) continue;
    await bucket.put(workspaceKey(name, file.path), file.body);
    added.push({ path: file.path, size: file.size });
    bytes += file.size;
  }

  if (added.length > 0) {
    const at = options.now ?? Date.now;
    const manifest: BackupManifest = {
      version: 1,
      // Keep the container walk's stamp when there is one; see the module note.
      savedAt: existing?.savedAt ?? new Date(at()).toISOString(),
      files: [...(existing?.files ?? []), ...added],
    };
    // Last, like `syncUp`: a manifest naming a body that was never written
    // would make a restore fail on a path that does not exist.
    await bucket.put(manifestKey(name), JSON.stringify(manifest));
  }

  // The rollback check reads this: an `exported:` newer than the last run says
  // the union in R2 is current. Written even when nothing was added, because
  // "the pass ran and found nothing new" is the fact being asserted.
  await options.storage?.put(exportedKey(name), (options.now ?? Date.now)());

  return {
    files: added.length,
    bytes,
    skipped,
    manifestFiles: manifestFiles + added.length,
    reason: added.length > 0 ? 'exported' : 'nothing-to-add',
  };
}
