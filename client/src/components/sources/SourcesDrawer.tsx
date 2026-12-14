import { useEffect, useState } from "react";
import type { JobStatus } from "../../api/jobs";
import { useServerReady } from "../../hooks/server/useServerReady";
import {
  useDeleteJobMutation,
  useJobsQuery,
} from "../../hooks/queries/useJobQueries";
import { useSources } from "../../sources/useSources";
import { useShell } from "../app/shellContext";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Icon } from "../ui/Icon";
import { SourceRow } from "./SourceRow";
import { useDraftKey } from "./useDraftKey";

const FILTERS: { label: string; status: JobStatus | null }[] = [
  { label: "All", status: null },
  { label: "Ready", status: "completed" },
  { label: "Failed", status: "failed" },
];

const SEARCH_DEBOUNCE_MS = 250;

/**
 * Every transcript the user owns, and the one place a finished one gets pulled
 * onto the message being written — no second upload, no second transcription.
 */
export function SourcesDrawer() {
  const { setSourcesOpen, openSource, setOpenSource } = useShell();
  const ready = useServerReady();
  const draftKey = useDraftKey();
  const { attachExisting, dropDeletedSource } = useSources(draftKey);

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [status, setStatus] = useState<JobStatus | null>(null);
  // While a row is being dragged the backdrop lets the pointer through, so the
  // chat behind it can take the drop.
  const [dragging, setDragging] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{
    audioUploadId: string;
    fileName: string;
  } | null>(null);

  const jobsQuery = useJobsQuery(ready, {
    status,
    q: debouncedSearch || null,
  });
  const deleteJob = useDeleteJobMutation();

  useEffect(() => {
    const timer = window.setTimeout(
      () => setDebouncedSearch(search.trim()),
      SEARCH_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [search]);

  // Escape closes the drawer, but only once whatever is stacked on top of it
  // has taken its own turn.
  const dialogOpen = !!deleteTarget || !!openSource;
  useEffect(() => {
    if (dialogOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSourcesOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [dialogOpen, setSourcesOpen]);

  const jobs = jobsQuery.data?.pages.flatMap((page) => page.jobs) ?? [];

  return (
    <>
      <button
        type="button"
        aria-label="Close sources"
        onClick={() => setSourcesOpen(false)}
        className={`fixed inset-0 z-40 animate-fade-in bg-ink/30 ${dragging ? "pointer-events-none" : ""}`}
      />

      <aside
        aria-label="Sources"
        className="fixed inset-y-0 right-0 z-40 flex w-full max-w-md animate-slide-in-right flex-col border-l border-line bg-canvas shadow-xl"
      >
        <div className="flex h-14 shrink-0 items-center justify-between px-4">
          <h2 className="eyebrow text-ink">Sources</h2>
          <button
            type="button"
            onClick={() => setSourcesOpen(false)}
            aria-label="Close sources"
            className="press rounded-lg p-2 text-muted hover:bg-hover hover:text-ink"
          >
            <Icon name="close" className="h-5 w-5" />
          </button>
        </div>

        <div className="shrink-0 space-y-3 px-4 pb-3">
          <div className="flex items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-2">
            <Icon name="search" className="h-4 w-4 shrink-0 text-faint" />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search by file name"
              aria-label="Search sources"
              className="w-full bg-transparent text-sm outline-none placeholder:text-faint pointer-coarse:text-[16px]"
            />
          </div>

          <div className="flex gap-1.5">
            {FILTERS.map((filter) => (
              <button
                key={filter.label}
                type="button"
                onClick={() => setStatus(filter.status)}
                aria-pressed={status === filter.status}
                className={`rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors pointer-coarse:px-3 pointer-coarse:py-2 ${
                  status === filter.status
                    ? "bg-signal-tint text-signal-ink"
                    : "text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                {filter.label}
              </button>
            ))}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto border-t border-line">
          {jobsQuery.isLoading ? (
            <p className="p-4 text-sm text-faint">Loading sources…</p>
          ) : jobsQuery.error ? (
            <p className="p-4 text-sm text-live">Sources couldn't be loaded.</p>
          ) : jobs.length === 0 ? (
            <p className="p-4 text-sm text-faint">
              {debouncedSearch || status
                ? "Nothing matches that."
                : "Drop a recording into a message and it shows up here."}
            </p>
          ) : (
            <>
              <ul>
                {jobs.map((job) => (
                  <SourceRow
                    key={job.audioUploadId}
                    job={job}
                    onOpen={() =>
                      setOpenSource({
                        kind: "transcript",
                        audioUploadId: job.audioUploadId,
                        fileName: job.fileName,
                      })
                    }
                    onAttach={() =>
                      attachExisting({
                        audioUploadId: job.audioUploadId,
                        fileName: job.fileName,
                        source: job.source,
                      })
                    }
                    onDragChange={setDragging}
                    onDelete={() =>
                      setDeleteTarget({
                        audioUploadId: job.audioUploadId,
                        fileName: job.fileName,
                      })
                    }
                  />
                ))}
              </ul>
              {jobsQuery.hasNextPage && (
                <button
                  type="button"
                  onClick={() => void jobsQuery.fetchNextPage()}
                  disabled={jobsQuery.isFetchingNextPage}
                  className="w-full px-4 py-3 text-sm text-muted transition-colors hover:text-ink disabled:opacity-50"
                >
                  {jobsQuery.isFetchingNextPage ? "Loading…" : "Load more"}
                </button>
              )}
            </>
          )}
        </div>
      </aside>

      {deleteTarget && (
        <ConfirmDialog
          title="Delete this source?"
          body={`“${deleteTarget.fileName}” and its transcript are removed. Sources attached to sent messages cannot be deleted.`}
          confirmLabel="Delete source"
          onConfirm={() => {
            deleteJob.mutate({ audioUploadId: deleteTarget.audioUploadId });
            dropDeletedSource(deleteTarget.audioUploadId);
            if (
              openSource?.kind === "transcript" &&
              openSource.audioUploadId === deleteTarget.audioUploadId
            ) {
              setOpenSource(null);
            }
            setDeleteTarget(null);
          }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </>
  );
}
