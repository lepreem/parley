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
 * or the bucket, so it can be joined into a chat's context (for `charCount`) and
 * read only for the turns that make the budget. Read scoped by owner; presence
 * of a row means a valid transcript is ready.
 */

/** A transcript as it's stored: what was said, with when, and in what language. */
type TranscriptToSave = {
  segments: readonly TranscriptSegment[];
  /** A BCP-47 tag ("de", "ar-JO"); null when the transcriber named none. */
  language: string | null;
  /** A YouTube video's own captions, not its audio transcribed. */
  fromCaptions: boolean;
};

async function insertTranscript(
  audioUploadId: UploadId,
  { segments, language, fromCaptions }: TranscriptToSave,
  executor: Executor = db,
) {
  const content = transcriptText(segments);
  await executor.insert(TranscriptContents).values({
    audioUploadId,
    content,
    segments: [...segments],
    language,
    fromCaptions,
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
  transcript: TranscriptToSave,
  claimToken: string,
  /** The source's name from now on, when the transcript is what names it. */
  name?: string,
) {
  return db.transaction(async (tx) => {
    const ownsJob = await jobs.completeAudioJob(audioUploadId, claimToken, tx);
    if (!ownsJob) return false;

    await insertTranscript(audioUploadId, transcript, tx);
    if (name) {
      await tx
        .update(Attachments)
        .set({ fileName: name })
        .where(eq(Attachments.attachmentId, audioUploadId));
    }
    return true;
  });
}

/**
 * A completed YouTube job's transcript of the video, whoever's job it is, or
 * null when no one has one. The one read here not scoped by owner: it only
 * matches YouTube transcripts, the text of a public video, and the caller
 * copies it into a job of its own rather than linking anyone to this one.
 *
 * The video's captions are only for a request that takes them. Comes with
 * the name that job's source was given, which a copy takes too.
 */
export async function findYoutubeTranscript(
  youtubeVideoId: string,
  { useCaptionsIfAvailable }: { useCaptionsIfAvailable: boolean },
) {
  const [row] = await db
    .select({
      name: Attachments.fileName,
      transcript: {
        content: TranscriptContents.content,
        segments: TranscriptContents.segments,
        language: TranscriptContents.language,
        fromCaptions: TranscriptContents.fromCaptions,
        charCount: TranscriptContents.charCount,
      },
    })
    .from(AudioTranscriptionJobs)
    .innerJoin(
      TranscriptContents,
      eq(
        TranscriptContents.audioUploadId,
        AudioTranscriptionJobs.audioUploadId,
      ),
    )
    .innerJoin(
      Attachments,
      eq(Attachments.attachmentId, AudioTranscriptionJobs.audioUploadId),
    )
    .where(
      and(
        eq(AudioTranscriptionJobs.youtubeVideoId, youtubeVideoId),
        eq(AudioTranscriptionJobs.status, "completed"),
        useCaptionsIfAvailable
          ? undefined
          : eq(TranscriptContents.fromCaptions, false),
      ),
    )
    .limit(1);

  return row ?? null;
}

type ReusableTranscript = NonNullable<
  Awaited<ReturnType<typeof findYoutubeTranscript>>
>["transcript"];

/**
 * A YouTube job that starts out completed, with a copy of a transcript the
 * video already has, in one transaction. Nothing is fetched or transcribed
 * for it, so no audio is recorded for it either.
 */
export async function createReusedYoutubeJob(
  job: Omit<Parameters<typeof jobs.createAudioJob>[0], "status">,
  transcript: ReusableTranscript,
) {
  await db.transaction(async (tx) => {
    await jobs.createAudioJob({ ...job, status: "completed" }, tx);
    await tx.insert(TranscriptContents).values({
      audioUploadId: job.audioUploadId,
      ...transcript,
    });
  });
}

/**
 * Bodies for a set of turns at once, keyed by audioUploadId, each with what
 * the model is told about where it came from — the batched context read.
 */
export async function findTranscripts(
  userId: string,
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
    .where(
      and(
        attachments.userOwnsAttachments({ userId, kind: "audio" }),
        inArray(TranscriptContents.audioUploadId, [...audioUploadIds]),
      ),
    );

  return new Map(
    rows.map(({ audioUploadId, content, ...label }) => [
      audioUploadId,
      { content, label },
    ]),
  );
}

/**
 * A job's transcript as its own page shows it: the text, and how long the
 * recording runs. Null when the person has no transcript by that id.
 */
export async function findJobTranscript(userId: string, audioUploadId: string) {
  const [row] = await db
    .select({
      content: TranscriptContents.content,
      segments: TranscriptContents.segments,
    })
    .from(TranscriptContents)
    .innerJoin(
      Attachments,
      eq(Attachments.attachmentId, TranscriptContents.audioUploadId),
    )
    .where(
      and(
        attachments.userOwnsAttachments({ userId, kind: "audio" }),
        eq(TranscriptContents.audioUploadId, audioUploadId),
      ),
    )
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
  userId: string,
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
        attachments.userOwnsAttachments({ userId, kind: "audio" }),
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
