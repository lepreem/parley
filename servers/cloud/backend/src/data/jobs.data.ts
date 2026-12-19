import { randomUUID } from "node:crypto";
import {
  and,
  desc,
  eq,
  getTableColumns,
  ilike,
  inArray,
  lt,
  or,
  sql,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { Attachments, AudioTranscriptionJobs, db, type Executor } from "../db";
import type { jobStatusEnum } from "../db";
import type { UploadId } from "@parley/server-kit/ids";
import * as attachments from "./attachments.data";

/**
 * The API reads and writes this table both on the request path and as
 * transcription moves a job through its states.
 *
 * Types are derived from the schema rather than imported from the request
 * schemas: the data layer doesn't depend on the HTTP one.
 */
type JobStatus = (typeof jobStatusEnum.enumValues)[number];

type AudioJobRow = typeof AudioTranscriptionJobs.$inferSelect;

/* ---------------------------------------------------------------- API reads */

export async function findAudioJob(userId: string, audioUploadId: string) {
  const [row] = await db
    .select({
      audioUploadId: AudioTranscriptionJobs.audioUploadId,
      fileName: Attachments.fileName,
      source: AudioTranscriptionJobs.source,
      status: AudioTranscriptionJobs.status,
      error: AudioTranscriptionJobs.error,
      youtubeVideoId: AudioTranscriptionJobs.youtubeVideoId,
    })
    .from(AudioTranscriptionJobs)
    .innerJoin(
      Attachments,
      eq(Attachments.attachmentId, AudioTranscriptionJobs.audioUploadId),
    )
    .where(
      and(
        eq(AudioTranscriptionJobs.audioUploadId, audioUploadId),
        eq(Attachments.userId, userId),
      ),
    )
    .limit(1);

  return row ?? null;
}

/**
 * The person's own job for this video that hasn't failed, newest first, so
 * adding a video again hands back the source they already have rather than
 * a second copy of it. Null when they have none.
 */
export async function findOwnYoutubeJob(
  userId: string,
  youtubeVideoId: string,
) {
  const [row] = await db
    .select({ audioUploadId: AudioTranscriptionJobs.audioUploadId })
    .from(AudioTranscriptionJobs)
    .innerJoin(
      Attachments,
      eq(Attachments.attachmentId, AudioTranscriptionJobs.audioUploadId),
    )
    .where(
      and(
        eq(Attachments.userId, userId),
        eq(AudioTranscriptionJobs.youtubeVideoId, youtubeVideoId),
        inArray(AudioTranscriptionJobs.status, [
          "queued",
          "processing",
          "completed",
        ]),
      ),
    )
    .orderBy(desc(Attachments.createdAt))
    .limit(1);

  return row ?? null;
}

/* --------------------------------------------------------- API job listing */

type JobCursor = { createdAt: string; audioUploadId: string };

type JobSummary = {
  audioUploadId: string;
  fileName: string;
  source: AudioJobRow["source"];
  status: JobStatus;
  error: string | null;
  createdAt: Date;
};

/** The projection behind JobSummary — the list page needs no more. */
const audioJobColumns = {
  audioUploadId: AudioTranscriptionJobs.audioUploadId,
  fileName: Attachments.fileName,
  source: AudioTranscriptionJobs.source,
  status: AudioTranscriptionJobs.status,
  createdAt: Attachments.createdAt,
  error: AudioTranscriptionJobs.error,
};

/**
 * Keyset predicate: rows strictly "after" the cursor in (createdAt, audioUploadId)
 * DESC order. Casts the cursor timestamp in SQL so it works regardless of the
 * column's driver read mode.
 */
function afterCursor(
  createdAtCol: AnyPgColumn,
  audioUploadIdCol: AnyPgColumn,
  cursor: JobCursor | null,
) {
  if (!cursor) return undefined;
  const cursorCreatedAt = sql`${cursor.createdAt}::timestamptz`;
  return or(
    lt(createdAtCol, cursorCreatedAt),
    and(
      eq(createdAtCol, cursorCreatedAt),
      lt(audioUploadIdCol, cursor.audioUploadId),
    ),
  );
}

type JobsPageFilters = {
  userId: string;
  status?: JobStatus;
  searchQuery?: string;
  cursor: JobCursor | null;
  fetchCount: number;
};

/**
 * One page of the user's history, newest first. Returns whatever `fetchCount`
 * yields — the caller over-fetches to detect a next page, and owns the cursor
 * encoding. The audioUploadId tiebreak in the ordering is what makes the keyset
 * cursor deterministic.
 */
export async function findUserJobsPage(
  filters: JobsPageFilters,
): Promise<JobSummary[]> {
  const { userId, status, searchQuery, cursor, fetchCount } = filters;

  return db
    .select(audioJobColumns)
    .from(AudioTranscriptionJobs)
    .innerJoin(
      Attachments,
      eq(Attachments.attachmentId, AudioTranscriptionJobs.audioUploadId),
    )
    .where(
      and(
        eq(Attachments.userId, userId),
        eq(Attachments.kind, "audio"),
        status ? eq(AudioTranscriptionJobs.status, status) : undefined,
        searchQuery
          ? ilike(Attachments.fileName, `%${searchQuery}%`)
          : undefined,
        afterCursor(
          Attachments.createdAt,
          AudioTranscriptionJobs.audioUploadId,
          cursor,
        ),
      ),
    )
    .orderBy(
      desc(Attachments.createdAt),
      desc(AudioTranscriptionJobs.audioUploadId),
    )
    .limit(fetchCount);
}

/* --------------------------------------------------------------- API writes */

/**
 * The attachment row and the job row, together. `executor` lets a direct
 * upload's confirm write them in the transaction that confirms the upload.
 */
export async function createAudioJob(
  job: {
    audioUploadId: UploadId;
    userId: string;
    source: AudioJobRow["source"];
    fileName: string;
    mimeType: string | null;
    sizeBytes: number;
    youtubeVideoId?: string;
    /** Only for a job whose transcript is written with it. */
    status?: "completed";
  },
  executor: Executor = db,
) {
  const {
    audioUploadId,
    userId,
    source,
    fileName,
    mimeType,
    sizeBytes,
    youtubeVideoId,
    status,
  } = job;

  await executor.transaction(async (tx) => {
    await attachments.createAttachment(
      {
        attachmentId: audioUploadId,
        kind: "audio",
        userId,
        fileName,
        mimeType,
        sizeBytes,
      },
      tx,
    );
    await tx.insert(AudioTranscriptionJobs).values({
      audioUploadId,
      source,
      ...(youtubeVideoId !== undefined ? { youtubeVideoId } : {}),
      ...(status !== undefined ? { status } : {}),
    });
  });
}

/**
 * Deletes a job's audio attachment, and with it the job, unless it's linked to
 * a message or reserved for a response. Marks the audio as deleted in the same
 * transaction. Returns whether anything was deleted.
 */
export async function deleteAudioJob(userId: string, audioUploadId: string) {
  return db.transaction(async (tx) => {
    const deletedAudioUploadId =
      await attachments.deleteOwnedUnlinkedUnreservedAttachment(
        { userId, attachmentId: audioUploadId, kind: "audio" },
        tx,
      );
    return Boolean(deletedAudioUploadId);
  });
}

/**
 * A YouTube job whose captions couldn't be had. Not user-scoped: the queue's
 * message carries no session, only the id it was given.
 *
 * Only an unfinished job can fail this way. A report can arrive after the
 * job completed — a redelivered fetch that fails the second time — and must
 * not turn a job with a transcript into a failed one.
 */
export async function failAudioJobById(audioUploadId: string, error: string) {
  await db
    .update(AudioTranscriptionJobs)
    .set({ status: "failed", error })
    .where(
      and(
        eq(AudioTranscriptionJobs.audioUploadId, audioUploadId),
        inArray(AudioTranscriptionJobs.status, ["queued", "processing"]),
      ),
    );
}

/* ------------------------------------------------------------ worker writes */

/**
 * Read the attachment in the claim statement so a failed lookup can't leave
 * the job processing and out of reach of an ordinary retry.
 *
 * A broker-redelivered message may also reclaim
 * `processing`: losing the old consumer connection requeues its unACKed message,
 * but does not prove the old process stopped. Replacing claimToken fences that
 * worker out of every terminal write if it later finishes.
 */
export async function claimAudioJob(
  audioUploadId: UploadId,
  allowProcessingRecovery = false,
) {
  const claimToken = randomUUID();
  const [job] = await db
    .update(AudioTranscriptionJobs)
    .set({ status: "processing", claimToken })
    .from(Attachments)
    .where(
      and(
        eq(AudioTranscriptionJobs.audioUploadId, audioUploadId),
        eq(Attachments.attachmentId, AudioTranscriptionJobs.audioUploadId),
        allowProcessingRecovery
          ? inArray(AudioTranscriptionJobs.status, ["queued", "processing"])
          : eq(AudioTranscriptionJobs.status, "queued"),
      ),
    )
    .returning({
      ...getTableColumns(AudioTranscriptionJobs),
      userId: Attachments.userId,
      fileName: Attachments.fileName,
    });

  return job ? { ...job, claimToken } : null;
}

/**
 * A terminal transition belongs only to the latest claimant. Returns false when
 * this worker lost ownership, so its caller can discard the stale result.
 */
export async function completeAudioJob(
  audioUploadId: UploadId,
  claimToken: string,
  executor: Executor = db,
) {
  const [row] = await executor
    .update(AudioTranscriptionJobs)
    .set({ status: "completed" })
    .where(
      and(
        eq(AudioTranscriptionJobs.audioUploadId, audioUploadId),
        eq(AudioTranscriptionJobs.status, "processing"),
        eq(AudioTranscriptionJobs.claimToken, claimToken),
      ),
    )
    .returning({ audioUploadId: AudioTranscriptionJobs.audioUploadId });

  return Boolean(row);
}

/**
 * Unclaims a job and resets it to `queued`, so the retry of its delivery
 * claims it as any queued job rather than taking over a claim. Only the
 * current claimant can, and only while the job is processing; false otherwise.
 */
export async function unclaimAndResetAudioJob(
  audioUploadId: UploadId,
  claimToken: string,
) {
  const [row] = await db
    .update(AudioTranscriptionJobs)
    .set({ status: "queued", claimToken: null })
    .where(
      and(
        eq(AudioTranscriptionJobs.audioUploadId, audioUploadId),
        eq(AudioTranscriptionJobs.status, "processing"),
        eq(AudioTranscriptionJobs.claimToken, claimToken),
      ),
    )
    .returning({ audioUploadId: AudioTranscriptionJobs.audioUploadId });

  return Boolean(row);
}

/**
 * `error` is shown to the user, so it says what happened, not how. Returns
 * false when this worker lost ownership, as completeAudioJob does.
 */
export async function failAudioJob(
  audioUploadId: UploadId,
  claimToken: string,
  error: string,
) {
  const [row] = await db
    .update(AudioTranscriptionJobs)
    .set({ status: "failed", error })
    .where(
      and(
        eq(AudioTranscriptionJobs.audioUploadId, audioUploadId),
        eq(AudioTranscriptionJobs.status, "processing"),
        eq(AudioTranscriptionJobs.claimToken, claimToken),
      ),
    )
    .returning({ audioUploadId: AudioTranscriptionJobs.audioUploadId });

  return Boolean(row);
}
