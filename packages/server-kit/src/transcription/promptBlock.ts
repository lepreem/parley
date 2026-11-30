import type { JobSource } from "@parley/contract";
import { youtubeWatchUrl } from "@parley/contract/youtube";

/** What the model is told about a transcript besides what was said. */
export type TranscriptLabel = {
  /** The source's name as the person sees it: a file name, or a video's title. */
  name: string;
  source: JobSource;
  /** The video a YouTube transcript came from; null otherwise. */
  youtubeVideoId: string | null;
};

const SOURCE_DESCRIPTIONS: Record<JobSource, string> = {
  audio: "audio file",
  video: "video file",
  youtube: "YouTube video",
};

function describeSource({ source, youtubeVideoId }: TranscriptLabel) {
  const description = SOURCE_DESCRIPTIONS[source];
  return youtubeVideoId
    ? `${description} ${youtubeWatchUrl(youtubeVideoId)}`
    : description;
}

/**
 * Kept to one line and free of the attribute's own quotes. Never longer than
 * the name, so the budget's estimate (transcriptBlockOverhead) holds.
 */
function attribute(value: string) {
  return value.replace(/"/g, "'").replace(/\s+/g, " ");
}

/**
 * A transcript as the model reads it: fenced in its own tags, with the
 * source's name and where it came from. Without them, two sources in one
 * message ran together, and the model couldn't say which one said what.
 */
export function transcriptBlock(label: TranscriptLabel, content: string) {
  return `<transcript name="${attribute(label.name)}" source="${describeSource(label)}">\n${content}\n</transcript>`;
}

const SEPARATOR = "\n\n";

/** A turn's text as the model reads it: its transcripts first, in link order. */
export function withTranscripts(
  content: string,
  transcripts: readonly { label: TranscriptLabel; content: string }[],
) {
  if (transcripts.length === 0) return content;
  const blocks = transcripts.map(({ label, content: text }) =>
    transcriptBlock(label, text),
  );
  return `${blocks.join(SEPARATOR)}${SEPARATOR}${content}`;
}

/** The longest a YouTube video id runs, with room to spare. */
const MAX_VIDEO_ID_CHARS = 16;

/**
 * At most how many characters a transcript adds to a turn besides its text
 * and its name: the tags, the longest source description and the separator.
 * For a budget counted before the blocks are built, as the local server's is
 * in SQL; it may count a few characters too many, never too few.
 */
export const TRANSCRIPT_BLOCK_FIXED_CHARS =
  transcriptBlock(
    {
      name: "",
      source: "youtube",
      youtubeVideoId: "x".repeat(MAX_VIDEO_ID_CHARS),
    },
    "",
  ).length + SEPARATOR.length;
