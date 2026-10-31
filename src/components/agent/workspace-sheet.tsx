// A read-only browser for the files an agent wrote in a conversation's workspace.
//
// Before this, a workspace was only visible when the model happened to preview a path
// in the transcript. The panel is deliberately a *reader*: open a folder, preview a
// raster image, download a file. No upload, no rename, no delete — the agent owns the
// workspace's contents, and a second writer with no undo would be a different feature.
//
// It also has to fail well. A conversation's container is stopped when nobody uses it,
// and starting one is slow (tens of seconds), so the loading state says that instead of
// pretending the request is hung. Every failure lands inside this sheet: the transcript
// and the composer are never affected.

import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  Download,
  FileText,
  Folder,
  FolderTree,
  Image as ImageIcon,
  Loader2,
  RotateCw,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  formatBytes,
  isWorkspacePreviewImage,
  WORKSPACE_DOWNLOAD_MAX_BYTES,
  WORKSPACE_MAX_ENTRIES,
  workspaceFileUrl,
  type WorkspaceEntry,
} from '@/lib/workspace-files';
import { m } from '@/paraglide/messages.js';
import { useAgentWorkspace } from '@/hooks/use-agent-workspace';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';

/** One row's box; a folder row is itself a button, a file row wraps its actions. */
const ROW =
  'flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none transition-colors focus-visible:ring-ring/50 focus-visible:ring-3 sm:min-h-9';

/** A breadcrumb crumb: plain text until hovered, and the current one is not a link. */
const CRUMB =
  'max-w-40 truncate rounded px-1 py-0.5 outline-none hover:underline focus-visible:ring-ring/50 focus-visible:ring-3';

type ListingState = ReturnType<typeof useAgentWorkspace>;

export function WorkspaceSheet({
  sessionId,
  open,
  onOpenChange,
}: {
  sessionId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [dir, setDir] = useState('');
  const [preview, setPreview] = useState<WorkspaceEntry | null>(null);
  // Disabled until the sheet is open: a listing starts the conversation's container if
  // it is stopped, and merely visiting a conversation must not do that.
  const listing = useAgentWorkspace(sessionId, dir, open);

  // Reopening starts at the root with nothing selected: a sheet that reopens inside a
  // folder the agent has since rewritten is a dead end, and a stale preview is worse.
  useEffect(() => {
    if (open) return;
    setDir('');
    setPreview(null);
  }, [open]);

  const segments = dir.split('/').filter(Boolean);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {/* Full width on a phone, a dialog-width column above it. `pe-12` keeps the
          header clear of the primitive's own close button. */}
      <SheetContent side="right" className="w-full gap-0 sm:max-w-md">
        <SheetHeader className="border-b pe-12">
          <SheetTitle className="flex items-center gap-2">
            <FolderTree className="text-muted-foreground size-4" aria-hidden />
            {m['settings.agent.workspace.title']()}
          </SheetTitle>
          <SheetDescription>
            {m['settings.agent.workspace.description']()}
          </SheetDescription>
        </SheetHeader>

        {preview ? (
          <Preview
            sessionId={sessionId}
            entry={preview}
            onBack={() => setPreview(null)}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center gap-1 border-b px-2 py-1.5">
              <nav
                aria-label={m['settings.agent.workspace.title']()}
                className="text-muted-foreground flex min-w-0 flex-1 flex-wrap items-center gap-0.5 text-xs"
              >
                <button
                  type="button"
                  onClick={() => setDir('')}
                  className={cn(
                    CRUMB,
                    segments.length === 0 &&
                      'text-foreground font-medium no-underline'
                  )}
                >
                  {m['settings.agent.workspace.root']()}
                </button>
                {segments.map((segment, index) => {
                  const path = segments.slice(0, index + 1).join('/');
                  return (
                    <span
                      key={path}
                      className="flex min-w-0 items-center gap-0.5"
                    >
                      <ChevronRight className="size-3 shrink-0" aria-hidden />
                      <button
                        type="button"
                        onClick={() => setDir(path)}
                        className={cn(
                          CRUMB,
                          index === segments.length - 1 &&
                            'text-foreground font-medium no-underline'
                        )}
                      >
                        {segment}
                      </button>
                    </span>
                  );
                })}
              </nav>
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-11 shrink-0 sm:size-8"
                aria-label={m['settings.agent.workspace.refresh']()}
                disabled={listing.isFetching}
                onClick={() => void listing.refetch()}
              >
                <RotateCw
                  className={cn(
                    'size-3.5',
                    listing.isFetching && 'animate-spin'
                  )}
                  aria-hidden
                />
              </Button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              <Listing
                sessionId={sessionId}
                listing={listing}
                onOpenDirectory={(path) => {
                  setPreview(null);
                  setDir(path);
                }}
                onPreview={setPreview}
              />
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** The directory's body: loading, unavailable, empty, or the rows themselves. */
function Listing({
  sessionId,
  listing,
  onOpenDirectory,
  onPreview,
}: {
  sessionId: string;
  listing: ListingState;
  onOpenDirectory: (path: string) => void;
  onPreview: (entry: WorkspaceEntry) => void;
}) {
  if (listing.isPending) {
    return (
      <div className="px-2 py-4 text-sm">
        <p className="flex items-center gap-2">
          <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden />
          {m['settings.agent.workspace.loading']()}
        </p>
        {/* The one thing the reader needs to know while this waits: it is not stuck. */}
        <p className="text-muted-foreground mt-1 text-xs">
          {m['settings.agent.workspace.loading_hint']()}
        </p>
      </div>
    );
  }

  if (listing.isError) {
    return (
      <div className="px-2 py-4 text-sm">
        <p className="font-medium">
          {m['settings.agent.workspace.unavailable']()}
        </p>
        {/* The server's own words: "Sandbox is not configured" and a container that
            refused to start are different problems, and only one is worth retrying. */}
        <p className="text-muted-foreground mt-1 text-xs break-words">
          {listing.error.message}
        </p>
        <Button
          variant="outline"
          size="sm"
          className="mt-3 min-h-11 sm:min-h-0"
          onClick={() => void listing.refetch()}
        >
          {m['settings.agent.workspace.retry']()}
        </Button>
      </div>
    );
  }

  if (listing.data.entries.length === 0) {
    return (
      <p className="text-muted-foreground px-2 py-4 text-sm">
        {m['settings.agent.workspace.empty']()}
      </p>
    );
  }

  return (
    <>
      <ul className="space-y-0.5">
        {listing.data.entries.map((entry) => (
          <li key={entry.path}>
            {entry.kind === 'dir' ? (
              <button
                type="button"
                onClick={() => onOpenDirectory(entry.path)}
                className={cn(ROW, 'hover:bg-muted text-left')}
              >
                <Folder
                  className="text-muted-foreground size-4 shrink-0"
                  aria-hidden
                />
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                <ChevronRight
                  className="text-muted-foreground size-3.5 shrink-0"
                  aria-hidden
                />
              </button>
            ) : (
              <div className={ROW}>
                {entry.kind === 'file' &&
                isWorkspacePreviewImage(entry.path) ? (
                  <button
                    type="button"
                    onClick={() => onPreview(entry)}
                    aria-label={m['settings.agent.workspace.preview_file']({
                      name: entry.name,
                    })}
                    className="hover:text-foreground focus-visible:ring-ring/50 flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-3"
                  >
                    <ImageIcon
                      className="text-muted-foreground size-4 shrink-0"
                      aria-hidden
                    />
                    <span className="min-w-0 truncate">{entry.name}</span>
                  </button>
                ) : (
                  // A symlink or a device is listed so the folder is not lying about
                  // its contents, but it opens nothing: the object refuses to follow one.
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <FileText
                      className="text-muted-foreground size-4 shrink-0"
                      aria-hidden
                    />
                    <span className="min-w-0 truncate">{entry.name}</span>
                  </span>
                )}
                {entry.size === undefined ? null : (
                  <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                    {formatBytes(entry.size)}
                  </span>
                )}
                {entry.kind === 'file' ? (
                  <DownloadAction sessionId={sessionId} entry={entry} />
                ) : null}
              </div>
            )}
          </li>
        ))}
      </ul>
      {listing.data.truncated ? (
        <p className="text-muted-foreground px-2 py-2 text-xs">
          {m['settings.agent.workspace.truncated']({
            count: WORKSPACE_MAX_ENTRIES,
          })}
        </p>
      ) : null}
    </>
  );
}

/** One raster image, fetched from the same route the transcript's previews use. */
function Preview({
  sessionId,
  entry,
  onBack,
}: {
  sessionId: string;
  entry: WorkspaceEntry;
  onBack: () => void;
}) {
  const [broken, setBroken] = useState(false);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-1.5">
        <Button
          variant="ghost"
          size="sm"
          className="min-h-11 gap-1 sm:min-h-0"
          onClick={onBack}
        >
          <ArrowLeft className="size-3.5" aria-hidden />
          {m['settings.agent.workspace.back']()}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {broken ? (
          <p className="text-muted-foreground text-sm">
            {m['settings.agent.workspace.preview_failed']()}
          </p>
        ) : (
          <img
            src={workspaceFileUrl(sessionId, entry.path)}
            alt={entry.name}
            onError={() => setBroken(true)}
            className="border-border mx-auto max-h-[70dvh] max-w-full rounded-md border"
          />
        )}
        <div className="mt-3 flex items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground min-w-0 truncate">
            {entry.name}
            {entry.size === undefined ? '' : ` · ${formatBytes(entry.size)}`}
          </span>
          <DownloadAction sessionId={sessionId} entry={entry} />
        </div>
      </div>
    </div>
  );
}

/**
 * A file as an attachment.
 *
 * The route refuses an oversized download, but a link that opens a JSON error page is
 * no download at all — so a file whose listed size is already over the cap says so in
 * place, and the reader is not sent to a dead end. A file whose size the container
 * would not report still gets the link: the route stays the authority.
 */
function DownloadAction({
  sessionId,
  entry,
}: {
  sessionId: string;
  entry: WorkspaceEntry;
}) {
  if (entry.size !== undefined && entry.size > WORKSPACE_DOWNLOAD_MAX_BYTES) {
    return (
      <span className="text-muted-foreground shrink-0 text-xs">
        {m['settings.agent.workspace.too_large']()}
      </span>
    );
  }
  const label = m['settings.agent.workspace.download_file']({
    name: entry.name,
  });
  return (
    <a
      href={workspaceFileUrl(sessionId, entry.path, { download: true })}
      aria-label={label}
      title={label}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex size-11 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-3 sm:size-8"
    >
      <Download className="size-4" aria-hidden />
    </a>
  );
}
