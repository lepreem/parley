import { localId } from "../lib/localId";

type SourceKind = "image" | "audio" | "video" | "youtube";

/**
 * A source's whole life, in order. Everything but `image` passes through
 * `transcribing`, which is the wait the composer blocks on: the API refuses a
 * turn that names a transcript the worker hasn't written yet.
 */
type SourceStatus =
  "preparing" | "uploading" | "transcribing" | "ready" | "failed";

export type StagedSource = {
  localId: string;
  kind: SourceKind;
  name: string;
  status: SourceStatus;
  sourceUploadId: string | null;
  /** Object URL for image previews; revoked when the source is dropped. */
  previewUrl: string | null;
  charCount: number | null;
  /** How long the recording runs, in seconds, once it's transcribed. */
  durationSeconds: number | null;
  error: string | null;
  /** Kept so a failed upload can be retried without re-picking the file. */
  file: File | null;
  youtubeUrl: string | null;
};

export function isSourceInFlight(source: StagedSource): boolean {
  return (
    source.status === "preparing" ||
    source.status === "uploading" ||
    source.status === "transcribing"
  );
}

const statusLabels: Record<SourceStatus, string> = {
  preparing: "preparing",
  uploading: "uploading",
  transcribing: "transcribing",
  ready: "ready",
  failed: "failed",
};

/** A recording's length as people write it: 0:19, 4:05, or 1:02:03. */
export function formatLength(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${secs}`
    : `${minutes}:${secs}`;
}

export function sourceStatusLabel(source: StagedSource): string {
  if (source.status === "ready" && source.durationSeconds != null) {
    return `ready · ${formatLength(source.durationSeconds)}`;
  }
  return statusLabels[source.status];
}

/** A new source with every field it doesn't name left empty. */
export function stageSource(
  fields: Pick<StagedSource, "kind" | "name" | "status"> &
    Partial<StagedSource>,
): StagedSource {
  return {
    localId: localId(),
    sourceUploadId: null,
    previewUrl: null,
    charCount: null,
    durationSeconds: null,
    error: null,
    file: null,
    youtubeUrl: null,
    ...fields,
  };
}
