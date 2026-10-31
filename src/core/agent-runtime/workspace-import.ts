/**
 * One-time migration: the R2 backup a conversation already has → its SQLite
 * workspace.
 *
 * Layer: Frameworks & Drivers.
 *
 * Before the `computer` flag, `/workspace` lived only on the container's disk and
 * `Sandbox.syncUp` copied it to R2. A conversation that is flagged for the first
 * time has an empty workspace object and a backup full of real work; this is the
 * pass that puts the work where the file tools can see it.
 *
 * The layout is the v1 one `workspace-backup.ts` writes:
 *
 *   workspaces/<name>/manifest.json   { version: 1, savedAt, files: [{ path, size }] }
 *   workspaces/<name>/<path>          the body of one entry
 *
 * `<name>` is the conversation's external name (`<userId>:<conversationId>`), the
 * same value `Sandbox.syncUp`/`syncDown` receive as `sessionId`. The manifest's
 * paths are workspace-relative, so an entry lands at `<root>/<path>`.
 *
 * Two things make the pass safe to run again:
 *
 * - `restore:<name>` is the same resume marker `Sandbox.syncDown` uses: the
 *   `savedAt` of the manifest, how many entries were settled and the key of the
 *   last one. An object that dies halfway resumes at the next entry instead of
 *   re-writing the files that already landed.
 * - `imported:<name>` is written only after every entry has been settled, so the
 *   second call is a no-op rather than a second migration.
 *
 * The caps are the backup's own (`MAX_FILE_BYTES`, `MAX_TOTAL_BYTES`), applied to
 * the bytes that actually arrive rather than to the manifest's claim. A file over
 * a cap is reported in `skipped`, never silently dropped.
 *
 * A conversation with no manifest has nothing to import, which is not an error:
 * it returns `no-manifest` and writes no marker, so a backup that appears later
 * (a rolling deploy where the old code syncs up after this ran) is still imported.
 */

import {
  manifestKey,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  resumeIndex,
  workspaceKey,
  type BackupManifest,
  type RestoreWatermark,
} from './workspace-backup';

/** Root the file tools see (see `workspace.ts`). */
export const WORKSPACE_ROOT = '/workspace';

/** The part of an R2 bucket an import reads. */
export interface ImportBucket {
  get(key: string): Promise<{
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
  } | null>;
}

/** The part of the workspace filesystem an import writes through. */
export interface ImportFs {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  writeFile(path: string, content: Uint8Array): Promise<void>;
}

/**
 * Durable key/value the import records progress in.
 *
 * Deliberately injected rather than fixed to one object: the migration may run
 * inside the session object or the workspace object, and the keys are the
 * contract either way.
 */
export interface ImportStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  /** The workspace object's storage has it; a test double may not. */
  delete?(key: string): Promise<void | boolean>;
}

export type ImportReason =
  | 'imported'
  | 'nothing-to-import'
  | 'already-imported'
  | 'no-manifest'
  | 'no-binding'
  | 'manifest-unreadable';

export interface ImportResult {
  /** Entries written by this call (zero on a resumed-and-finished pass). */
  files: number;
  /** Bytes written by this call. */
  bytes: number;
  /** Entries left behind, with the reason, the way a backup reports them. */
  skipped: string[];
  /** Entry index this call resumed at. */
  resumedFrom: number;
  reason: ImportReason;
}

export interface ImportOptions {
  /** Conversation name: `manifestKey(name)` and the R2 prefix. */
  name: string;
  bucket?: ImportBucket;
  fs: ImportFs;
  storage: ImportStorage;
  /** Workspace root the manifest paths land under. */
  root?: string;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  now?: () => number;
}

export function importedKey(name: string): string {
  return `imported:${name}`;
}

/** Same shape and key as the container restore marker; see `workspace-backup.ts`. */
export function importWatermarkKey(name: string): string {
  return `restore:${name}`;
}

/**
 * A manifest path as a workspace-relative one, or null when it could escape.
 *
 * The manifest is data from R2, and the import writes without the tool layer's
 * path checks, so `..` and NULs are refused here rather than normalized: a
 * corrupt manifest must not turn into a write outside `/workspace`.
 */
function safeRelativePath(path: string): string | null {
  if (typeof path !== 'string' || path.includes('\0')) return null;
  const clean = path.replace(/^\/+/, '');
  const parts = clean.split('/').filter((part) => part && part !== '.');
  if (parts.length === 0 || parts.some((part) => part === '..')) return null;
  return parts.join('/');
}

function parentOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index <= 0 ? WORKSPACE_ROOT : path.slice(0, index);
}

function megabytes(bytes: number): number {
  return Math.round(bytes / 1024 / 1024);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Mark the workspace migrated and drop the resume point. */
async function finish(
  storage: ImportStorage,
  name: string,
  at: () => number
): Promise<void> {
  await storage.put(importedKey(name), at());
  await storage.delete?.(importWatermarkKey(name));
}

/**
 * Copy a conversation's v1 backup into its workspace, once.
 *
 * Never throws for "there is nothing to import": a missing binding and a missing
 * manifest both return a reason. A malformed manifest returns
 * `manifest-unreadable` without writing anything — a partial write from an
 * unparsed file list would be a migration nobody could reason about later.
 */
export async function importWorkspace(
  options: ImportOptions
): Promise<ImportResult> {
  const { bucket, fs, storage } = options;
  const name = options.name;
  const root = options.root ?? WORKSPACE_ROOT;
  const maxFile = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotal = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const at = options.now ?? Date.now;
  const skipped: string[] = [];
  const result = (
    reason: ImportReason,
    resumedFrom = 0,
    files = 0,
    bytes = 0
  ): ImportResult => ({ files, bytes, skipped, resumedFrom, reason });

  // The marker is checked before the bucket: an already-migrated conversation
  // must not even read the manifest again.
  if ((await storage.get<number>(importedKey(name))) !== undefined) {
    return result('already-imported');
  }
  if (!bucket) return result('no-binding');

  const object = await bucket.get(manifestKey(name));
  if (!object) return result('no-manifest');

  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(await object.text()) as BackupManifest;
  } catch {
    return result('manifest-unreadable');
  }
  if (
    manifest?.version !== 1 ||
    typeof manifest.savedAt !== 'string' ||
    !Array.isArray(manifest.files)
  ) {
    return result('manifest-unreadable');
  }

  const watermark = await storage.get<RestoreWatermark>(
    importWatermarkKey(name)
  );
  const start = resumeIndex(manifest, watermark, name);

  if (manifest.files.length === 0) {
    // A v1 manifest with no entries is a fact, not an empty backup: there is
    // nothing to copy, and recording the migration is the whole outcome.
    await finish(storage, name, at);
    return result('imported');
  }
  if (start >= manifest.files.length) {
    // The object died after the last file but before `imported:` landed.
    await finish(storage, name, at);
    return result('imported', start);
  }
  if (start === 0) {
    // Written before the first file, so a crash after the first one still
    // resumes instead of treating the workspace as untouched.
    await storage.put(importWatermarkKey(name), {
      savedAt: manifest.savedAt,
      restored: 0,
      lastKey: null,
    } satisfies RestoreWatermark);
  }

  // What an interrupted earlier pass already carried, so a resume cannot copy
  // another full `MAX_TOTAL_BYTES` on top of the first one. The manifest's sizes
  // are the only record the watermark keeps; over-counting a skipped entry is
  // the safe direction for a cap.
  let carried = 0;
  for (let index = 0; index < start; index += 1) {
    carried += Math.max(0, Number(manifest.files[index]?.size) || 0);
  }

  let files = 0;
  let bytes = 0;
  for (let index = start; index < manifest.files.length; index += 1) {
    const file = manifest.files[index];
    const relative = safeRelativePath(file?.path);
    const declared = Math.max(0, Number(file?.size) || 0);

    if (!relative) {
      skipped.push(`${file?.path ?? 'entry'} (unsafe path)`);
    } else if (declared > maxFile) {
      skipped.push(
        `${relative} (${megabytes(declared)} MB, over the ${megabytes(maxFile)} MB file cap)`
      );
    } else if (carried + bytes + declared > maxTotal) {
      skipped.push(`${relative} (over the ${megabytes(maxTotal)} MB total)`);
    } else {
      const stored = await bucket.get(workspaceKey(name, file.path));
      if (!stored) {
        skipped.push(relative);
      } else {
        const body = new Uint8Array(await stored.arrayBuffer());
        if (body.byteLength > maxFile) {
          skipped.push(
            `${relative} (${megabytes(body.byteLength)} MB, over the ${megabytes(maxFile)} MB file cap)`
          );
        } else if (carried + bytes + body.byteLength > maxTotal) {
          skipped.push(
            `${relative} (over the ${megabytes(maxTotal)} MB total)`
          );
        } else {
          const target = `${root}/${relative}`;
          try {
            // `WorkspaceFilesystem.writeFile` does not create the parent, and a
            // manifest path can be nested.
            await fs.mkdir(parentOf(target), { recursive: true });
            await fs.writeFile(target, body);
            files += 1;
            bytes += body.byteLength;
          } catch (error) {
            skipped.push(`${relative}: ${describe(error)}`);
          }
        }
      }
    }

    // Settled — written, missing, over a cap or refused — so a resume never
    // revisits it. A failed write is retried only by a fresh migration, which
    // is why a failure is reported rather than swallowed silently.
    await storage.put(importWatermarkKey(name), {
      savedAt: manifest.savedAt,
      restored: index + 1,
      lastKey: workspaceKey(name, file.path),
    } satisfies RestoreWatermark);
  }

  await finish(storage, name, at);
  return {
    files,
    bytes,
    skipped,
    resumedFrom: start,
    reason: files > 0 ? 'imported' : 'nothing-to-import',
  };
}
