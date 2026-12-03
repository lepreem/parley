import { and, asc, eq, inArray } from "drizzle-orm";
import {
  Attachments,
  AudioTranscriptionJobs,
  ChatMessageAttachmentLinks,
  TranscriptContents,
  db,
  type Executor,
} from "../db";

import * as jobs from "./jobs.data";
import type { JobSource } from "@parley/contract";
import {
  durationOf,
  transcriptText,
  type TranscriptSegment,
} from "@parley/server-kit/transcription/transcript";
import type { UploadId } from "@parley/server-kit/ids";
import type { TranscriptLabel } from "@parley/server-kit/transcription/promptBlock";
import * as attachments from "./attachments.data";

/**
 * The transcript a completed job produced. Lives here, not in the job row
 * or a file, so it can be joined into a chat's context (for `charCount`) and
 * read only for the turns that make the budget. Presence of a row means a
 * valid transcript is ready.
 */

async function insertTranscript(
  audioUploadId: UploadId,
  segments: readonly TranscriptSegment[],
  executor: Executor = db,
) {
  const content = transcriptText(segments);
  await executor.insert(TranscriptContents).values({
    audioUploadId,
    content,
    segments: [...segments],
    charCount: content.length,
  });
}

/**
 * Stores the transcript and marks the job completed in one transaction, so a
 * crash can't leave a job stuck `processing` with a transcript already written
 * (or a completed job with none).
 */
export async function saveCompletedTranscript(
  audioUploadId: UploadId,
  segments: readonly TranscriptSegment[],
  claimToken: string,
) {
  return db.transaction(async (tx) => {
    const ownsJob = await jobs.completeAudioJob(audioUploadId, claimToken, tx);
    if (!ownsJob) return false;

    await insertTranscript(audioUploadId, segments, tx);
    return true;
  });
}

/**
 * Bodies for a set of turns at once, keyed by audioUploadId, each with what
 * the model is told about where it came from — the batched context read.
 */
export async function findTranscripts(
  audioUploadIds: readonly string[],
): Promise<Map<string, { content: string; label: TranscriptLabel }>> {
  if (audioUploadIds.length === 0) return new Map();

  const rows = await db
    .select({
      audioUploadId: TranscriptContents.audioUploadId,
      content: TranscriptContents.content,
      name: Attachments.fileName,
      source: AudioTranscriptionJobs.source,
      youtubeVideoId: AudioTranscriptionJobs.youtubeVideoId,
    })
    .from(TranscriptContents)
    .innerJoin(
      Attachments,
      eq(Attachments.attachmentId, TranscriptContents.audioUploadId),
    )
    .innerJoin(
      AudioTranscriptionJobs,
      eq(
        AudioTranscriptionJobs.audioUploadId,
        TranscriptContents.audioUploadId,
      ),
    )
    .where(inArray(TranscriptContents.audioUploadId, [...audioUploadIds]));

  return new Map(
    rows.map(({ audioUploadId, content, ...label }) => [
      audioUploadId,
      { content, label },
    ]),
  );
}

/**
 * A job's transcript as its own page shows it: the text, and how long the
 * recording runs. Null when there's no transcript by that id.
 */
export async function findJobTranscript(audioUploadId: string) {
  const [row] = await db
    .select({
      content: TranscriptContents.content,
      segments: TranscriptContents.segments,
    })
    .from(TranscriptContents)
    .where(eq(TranscriptContents.audioUploadId, audioUploadId))
    .limit(1);

  return row
    ? { content: row.content, durationSeconds: durationOf(row.segments) }
    : null;
}

export type StoredTranscriptAttachment = {
  audioUploadId: string;
  fileName: string;
  source: JobSource;
  charCount: number | null;
};

/** Ordered transcription attachments grouped by chat message. */
export async function findMessageTranscriptAttachments(
  messageIds: readonly string[],
): Promise<Map<string, StoredTranscriptAttachment[]>> {
  const transcriptionsByMessageId = new Map<
    string,
    StoredTranscriptAttachment[]
  >();
  if (messageIds.length === 0) return transcriptionsByMessageId;

  const rows = await db
    .select({
      messageId: ChatMessageAttachmentLinks.messageId,
      audioUploadId: AudioTranscriptionJobs.audioUploadId,
      fileName: Attachments.fileName,
      source: AudioTranscriptionJobs.source,
      charCount: TranscriptContents.charCount,
    })
    .from(ChatMessageAttachmentLinks)
    .innerJoin(
      Attachments,
      and(
        eq(Attachments.attachmentId, ChatMessageAttachmentLinks.attachmentId),
        attachments.attachmentsOfKind({ kind: "audio" }),
      ),
    )
    .innerJoin(
      AudioTranscriptionJobs,
      eq(
        AudioTranscriptionJobs.audioUploadId,
        ChatMessageAttachmentLinks.attachmentId,
      ),
    )
    .leftJoin(
      TranscriptContents,
      and(
        eq(
          TranscriptContents.audioUploadId,
          AudioTranscriptionJobs.audioUploadId,
        ),
      ),
    )
    .where(inArray(ChatMessageAttachmentLinks.messageId, [...messageIds]))
    .orderBy(
      asc(ChatMessageAttachmentLinks.messageId),
      asc(ChatMessageAttachmentLinks.position),
    );

  for (const { messageId, ...transcription } of rows) {
    const transcripts = transcriptionsByMessageId.get(messageId) ?? [];
    transcripts.push(transcription);
    transcriptionsByMessageId.set(messageId, transcripts);
  }

  return transcriptionsByMessageId;
}
