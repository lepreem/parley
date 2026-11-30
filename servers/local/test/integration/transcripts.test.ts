import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../core/db", async () =>
  (await import("../helpers/inMemoryDb")).inMemoryDbModule(),
);

import { AudioTranscriptionJobs, db, TranscriptContents } from "../../core/db";
import { deleteAllRows } from "../helpers/inMemoryDb";
import * as jobs from "../../core/data/jobs.data";
import * as transcripts from "../../core/data/transcripts.data";

/** A queued audio job, claimed, as the transcription handler holds it. */
async function claimedJob() {
  const audioUploadId = randomUUID();
  await jobs.createAudioJob({
    audioUploadId,
    source: "audio",
    fileName: "talk.mp3",
    mimeType: "audio/mpeg",
    sizeBytes: 5,
  });
  const job = await jobs.claimAudioJob(audioUploadId);
  return { audioUploadId, claimToken: job!.claimToken };
}

beforeEach(async () => {
  await deleteAllRows(db);
});

describe("saveCompletedTranscript", () => {
  it("stores the transcript and completes the job", async () => {
    const { audioUploadId, claimToken } = await claimedJob();

    expect(
      await transcripts.saveCompletedTranscript(
        audioUploadId,
        [{ start: 1, end: 2, text: "Hello there" }],
        claimToken,
      ),
    ).toBe(true);

    expect(await db.select().from(TranscriptContents)).toEqual([
      {
        audioUploadId,
        content: "[0:01] Hello there",
        segments: [{ start: 1, end: 2, text: "Hello there" }],
        charCount: 18,
      },
    ]);
    const [job] = await db.select().from(AudioTranscriptionJobs);
    expect(job?.status).toBe("completed");
  });

  it("stores nothing for a claim that's no longer the job's", async () => {
    const { audioUploadId } = await claimedJob();

    expect(
      await transcripts.saveCompletedTranscript(
        audioUploadId,
        [{ start: 0, end: 1, text: "stale transcript" }],
        randomUUID(),
      ),
    ).toBe(false);

    expect(await db.select().from(TranscriptContents)).toEqual([]);
    const [job] = await db.select().from(AudioTranscriptionJobs);
    expect(job?.status).toBe("processing");
  });
});

describe("findTranscripts", () => {
  it("finds the transcripts asked for, by upload id", async () => {
    const first = await claimedJob();
    const second = await claimedJob();
    await transcripts.saveCompletedTranscript(
      first.audioUploadId,
      [{ start: 0, end: 1, text: "first" }],
      first.claimToken,
    );
    await transcripts.saveCompletedTranscript(
      second.audioUploadId,
      [{ start: 0, end: 1, text: "second" }],
      second.claimToken,
    );

    expect(await transcripts.findTranscripts([first.audioUploadId])).toEqual(
      new Map([
        [
          first.audioUploadId,
          {
            content: "[0:00] first",
            label: { name: "talk.mp3", source: "audio", youtubeVideoId: null },
          },
        ],
      ]),
    );
  });

  it("finds nothing when asked for nothing", async () => {
    expect(await transcripts.findTranscripts([])).toEqual(new Map());
  });
});

describe("findJobTranscript", () => {
  it("gives the text and how long the recording runs", async () => {
    const job = await claimedJob();
    await transcripts.saveCompletedTranscript(
      job.audioUploadId,
      [
        { start: 0, end: 4, text: "hello" },
        { start: 4, end: 19.5, text: "there" },
      ],
      job.claimToken,
    );

    expect(await transcripts.findJobTranscript(job.audioUploadId)).toEqual({
      content: "[0:00] hello there",
      durationSeconds: 19.5,
    });
  });

  it("finds nothing for a job with no transcript yet", async () => {
    const job = await claimedJob();

    expect(await transcripts.findJobTranscript(job.audioUploadId)).toBeNull();
  });
});
