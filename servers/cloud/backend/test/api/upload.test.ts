import { describe, it, expect, vi, beforeEach } from "vitest";

const MAX_AUDIO_BYTES = 50 * 1024 * 1024;

const {
  mockInsert,
  mockUpdate,
  mockUpdateSet,
  mockSendEvent,
  mockCreateUploadUrl,
  mockInspectUploadedObject,
  mockSelectRows,
  ledger,
} = vi.hoisted(() => ({
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockUpdateSet: vi.fn(),
  mockSendEvent: vi.fn(),
  mockCreateUploadUrl: vi.fn(),
  mockInspectUploadedObject: vi.fn(),
  // What any select resolves to: the rows a lookup finds.
  mockSelectRows: vi.fn((): unknown[] => []),
  ledger: {
    recordPendingUpload: vi.fn(),
    recordConfirmedObjects: vi.fn(),
    findLedgerEntry: vi.fn(),
    claim: vi.fn(),
    forgetObjects: vi.fn(),
  },
}));

const { mockListChatModels } = vi.hoisted(() => ({
  mockListChatModels: vi.fn(),
}));
vi.mock("../../src/ai/chat", async (importActual) => {
  // importActual is the correct way to get real values inside vi.mock
  const actual = await importActual<typeof import("../../src/ai/chat")>();
  return {
    ...actual,
    listModels: mockListChatModels,
  };
});

vi.mock("../../src/db", async () => ({
  db: {
    insert: mockInsert,
    update: mockUpdate,
    select: () => {
      const query = {
        from: () => query,
        innerJoin: () => query,
        where: () => query,
        orderBy: () => query,
        limit: async () => mockSelectRows(),
      };
      return query;
    },
    // Job writes run in (nested) transactions; run them against the same
    // insert mock so those writes are recorded like plain ones.
    transaction: (run: (tx: unknown) => unknown) =>
      run({
        insert: mockInsert,
        transaction: (inner: (tx: unknown) => unknown) =>
          inner({ insert: mockInsert }),
      }),
  },
  ...(await import("../helpers/dbTableStubs")).tableStubs,
}));

// The ledger's SQL is covered by the integration tests; here it's the
// decisions made around it. A confirm that goes through runs its writes
// against the same insert mock as everything else.
vi.mock("../../src/data/storageLedger.data", () => ({
  recordPendingUpload: ledger.recordPendingUpload,
  recordConfirmedObjects: ledger.recordConfirmedObjects,
  findLedgerEntry: ledger.findLedgerEntry,
  forgetObjects: ledger.forgetObjects,
  confirmUpload: async (
    entry: unknown,
    withinMs: number,
    write: (executor: unknown) => Promise<unknown>,
  ) => {
    if (!(await ledger.claim(entry, withinMs))) return false;
    await write({
      insert: mockInsert,
      transaction: (run: (tx: unknown) => unknown) =>
        run({ insert: mockInsert }),
    });
    return true;
  },
}));

vi.mock("../../src/storage/bucket", () => ({
  // Literals (not the top-level consts): vi.mock factories can run during
  // import evaluation, before this module's own bindings initialize.
  AUDIO_BUCKET: "Audio",
  MAX_AUDIO_BYTES: 50 * 1024 * 1024,
  createUploadUrl: mockCreateUploadUrl,
  inspectUploadedObject: mockInspectUploadedObject,
}));

vi.mock("../../src/storage/sign", () => ({
  IMAGE_URL_TTL_SECONDS: 7 * 24 * 60 * 60,
  url: vi.fn(),
  urls: vi.fn(),
}));

vi.mock("../../src/message-queue/rabbitmq", () => ({
  queues: {
    TRANSCRIBE_AUDIO: "transcribe_audio",
    YT_FETCH_CAPTIONS: "yt_fetch_captions_single_consumer",
  },
  publish: mockSendEvent,
  broadcast: vi.fn(async () => {}),
}));

import { createApp } from "../../src/app";
import { CAPTIONS_ONLY } from "../../src/controllers/upload.controller";
import { resetRateLimits } from "../../src/memory/rateLimitCounts";
import { authedHeaders, sessionCookieHeader } from "../helpers/session";

async function postJson(path: string, body: unknown, userId = "user_01") {
  return (await createApp()).request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: await sessionCookieHeader(userId),
    },
    body: JSON.stringify(body),
  });
}

describe("POST /upload/text", () => {
  it("is gone — summarization is a chat prompt now", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/upload/text", {
      method: "POST",
      headers: await authedHeaders("user_01"),
      body: new FormData(),
    });
    expect(res.status).toBe(404);
  });
});

const HOUR_MS = 60 * 60 * 1000;
const URL_LIFETIME_MS = 2 * HOUR_MS;

describe("POST /upload/audio", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateUploadUrl.mockResolvedValue("https://storage.test/upload");
    ledger.recordPendingUpload.mockResolvedValue(undefined);
  });

  it("returns 401 without a session cookie", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/upload/audio", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });

    expect(res.status).toBe(401);
    expect(mockCreateUploadUrl).not.toHaveBeenCalled();
    expect(ledger.recordPendingUpload).not.toHaveBeenCalled();
  });

  it("records a pending upload and returns a URL bound to a fresh id", async () => {
    const res = await postJson("/upload/audio", {});

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      uploadId: string;
      signedUploadUrl: string;
    };
    expect(body.uploadId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.signedUploadUrl).toBe("https://storage.test/upload");
    const object = { kind: "audio", uploadId: body.uploadId };
    expect(mockCreateUploadUrl).toHaveBeenCalledWith("user_01", object);
    expect(ledger.recordPendingUpload).toHaveBeenCalledWith({
      userId: "user_01",
      ...object,
    });
    // No job yet: an upload that never lands leaves nothing in the sources.
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockSendEvent).not.toHaveBeenCalled();
  });

  // Otherwise an upload could land with nothing recording it.
  it("hands out no URL when the record can't be written", async () => {
    ledger.recordPendingUpload.mockRejectedValue(new Error("db down"));

    const res = await postJson("/upload/audio", {});

    expect(res.status).toBe(500);
    // The same JSON shape as every other error, with nothing internal in it.
    expect(await res.json()).toEqual({ message: "Internal server error" });
  });
});

describe("POST /upload/audio/confirm", () => {
  const UPLOAD_ID = "11111111-1111-4111-8111-111111111111";
  const entry = { userId: "user_01", kind: "audio", uploadId: UPLOAD_ID };
  let mockValues: ReturnType<typeof vi.fn>;

  function confirmBody(overrides: Record<string, unknown> = {}) {
    return {
      uploadId: UPLOAD_ID,
      fileName: "talk.webm",
      audioSource: "video",
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockValues = vi.fn().mockResolvedValue(undefined);
    mockInsert.mockReturnValue({ values: mockValues });
    mockUpdateSet.mockReturnValue({ where: vi.fn().mockResolvedValue([]) });
    mockUpdate.mockReturnValue({ set: mockUpdateSet });
    mockSendEvent.mockResolvedValue(undefined);
    ledger.findLedgerEntry.mockResolvedValue({
      status: "pending",
      createdAt: new Date(),
    });
    ledger.claim.mockResolvedValue(true);
    mockInspectUploadedObject.mockResolvedValue({
      ok: true,
      sizeBytes: 2048,
      contentType: "audio/webm",
    });
  });

  it("returns 401 without a session cookie", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/upload/audio/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(confirmBody()),
    });

    expect(res.status).toBe(401);
    expect(ledger.findLedgerEntry).not.toHaveBeenCalled();
  });

  it("returns 400 for an id that is not a uuid", async () => {
    const res = await postJson(
      "/upload/audio/confirm",
      confirmBody({ uploadId: "not-a-uuid" }),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: "Invalid upload id" });
    expect(ledger.findLedgerEntry).not.toHaveBeenCalled();
  });

  it("returns 400 without a file name", async () => {
    const res = await postJson(
      "/upload/audio/confirm",
      confirmBody({ fileName: "  " }),
    );

    expect(res.status).toBe(400);
    expect(ledger.findLedgerEntry).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid source", async () => {
    const res = await postJson(
      "/upload/audio/confirm",
      confirmBody({ audioSource: "invalid" }),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      message: 'Invalid source; use "video" or "audio" (or omit)',
    });
  });

  // Includes an id minted for an image: its record has the other kind.
  it("returns 404 for an id with no audio upload recorded", async () => {
    ledger.findLedgerEntry.mockResolvedValue(undefined);

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      message: "No uploaded audio to confirm",
    });
    expect(ledger.findLedgerEntry).toHaveBeenCalledWith(entry);
    expect(mockInspectUploadedObject).not.toHaveBeenCalled();
  });

  it("returns 404 for an upload whose object was deleted", async () => {
    ledger.findLedgerEntry.mockResolvedValue({
      status: "deleted",
      createdAt: new Date(),
    });

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(404);
    expect(ledger.claim).not.toHaveBeenCalled();
  });

  it("returns 409 for an upload already confirmed", async () => {
    ledger.findLedgerEntry.mockResolvedValue({
      status: "confirmed",
      createdAt: new Date(),
    });

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      message: "This upload was already confirmed",
    });
    expect(mockSendEvent).not.toHaveBeenCalled();
  });

  it("returns 404 when nothing has landed yet", async () => {
    mockInspectUploadedObject.mockResolvedValue({
      ok: false,
      reason: "missing",
    });

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(404);
    expect(ledger.claim).not.toHaveBeenCalled();
  });

  it("returns 410 for an upload handed out longer ago than the window", async () => {
    ledger.findLedgerEntry.mockResolvedValue({
      status: "pending",
      createdAt: new Date(Date.now() - URL_LIFETIME_MS - 1000),
    });

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({
      message: "This upload has expired; upload the file again",
    });
    expect(mockInspectUploadedObject).not.toHaveBeenCalled();
    expect(ledger.claim).not.toHaveBeenCalled();
  });

  it("still confirms an upload just inside the window", async () => {
    ledger.findLedgerEntry.mockResolvedValue({
      status: "pending",
      createdAt: new Date(Date.now() - URL_LIFETIME_MS + 60_000),
    });

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(200);
  });

  // A rejected upload writes nothing; the sweep removes it later.
  it("returns 400 for an object that is not audio, touching nothing", async () => {
    mockInspectUploadedObject.mockResolvedValue({
      ok: false,
      reason: "wrong-type",
      contentType: "application/zip",
      maxBytes: MAX_AUDIO_BYTES,
    });

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      message: "Expected an audio file, got: application/zip",
    });
    expect(ledger.claim).not.toHaveBeenCalled();
    expect(ledger.forgetObjects).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockSendEvent).not.toHaveBeenCalled();
  });

  it("names the type as unknown when storage recorded none", async () => {
    mockInspectUploadedObject.mockResolvedValue({
      ok: false,
      reason: "wrong-type",
      contentType: "",
      maxBytes: MAX_AUDIO_BYTES,
    });

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(await res.json()).toEqual({
      message: "Expected an audio file, got: unknown",
    });
  });

  it("returns 413 for an object over the cap, touching nothing", async () => {
    mockInspectUploadedObject.mockResolvedValue({
      ok: false,
      reason: "too-large",
      contentType: "audio/webm",
      maxBytes: MAX_AUDIO_BYTES,
    });

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      message: "Audio file is too large",
      maxBytes: MAX_AUDIO_BYTES,
    });
    expect(ledger.claim).not.toHaveBeenCalled();
    expect(mockSendEvent).not.toHaveBeenCalled();
  });

  it("gives a client no say in the transcription model", async () => {
    const res = await postJson(
      "/upload/audio/confirm",
      confirmBody({ transcriptModelId: "nova-3-pharma" }),
    );

    expect(res.status).toBe(200);
    expect(JSON.stringify(mockValues.mock.calls)).not.toContain(
      "nova-3-pharma",
    );
    expect(mockSendEvent).toHaveBeenCalledWith("transcribe_audio", {
      audioUploadId: UPLOAD_ID,
    });
  });

  it("confirms the upload with the job's rows, then queues transcription", async () => {
    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      audioUploadId: UPLOAD_ID,
      fileName: "talk.webm",
      size: 2048,
      mimeType: "audio/webm",
      source: "video",
    });
    expect(mockInspectUploadedObject).toHaveBeenCalledWith("user_01", {
      kind: "audio",
      uploadId: UPLOAD_ID,
    });
    expect(ledger.claim).toHaveBeenCalledWith(entry, URL_LIFETIME_MS);
    // The attachment row, then the job row, inside the confirm.
    expect(mockValues).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentId: UPLOAD_ID,
        kind: "audio",
        userId: "user_01",
        fileName: "talk.webm",
        mimeType: "audio/webm",
        sizeBytes: 2048,
      }),
    );
    expect(mockValues).toHaveBeenCalledWith(
      expect.objectContaining({
        audioUploadId: UPLOAD_ID,
        source: "video",
      }),
    );
    expect(mockSendEvent).toHaveBeenCalledWith("transcribe_audio", {
      audioUploadId: UPLOAD_ID,
    });
  });

  it("defaults the source to audio", async () => {
    const res = await postJson(
      "/upload/audio/confirm",
      confirmBody({ audioSource: undefined }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ source: "audio" });
  });

  // Two confirms at once: both find it pending, only one confirms it.
  it("returns 409 and queues nothing when another confirm got there first", async () => {
    ledger.claim.mockResolvedValue(false);

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      message: "This upload was already confirmed",
    });
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockSendEvent).not.toHaveBeenCalled();
  });

  // Otherwise the job would sit queued with no worker ever coming for it.
  it("fails the job when its queue publish doesn't go through", async () => {
    mockSendEvent.mockRejectedValueOnce(new Error("broker down"));

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(500);
    expect(mockUpdateSet).toHaveBeenCalledWith({
      status: "failed",
      error: "Could not be queued for processing",
    });
  });

  it("fails loudly and queues nothing when the job can't be written", async () => {
    mockValues.mockRejectedValueOnce(new Error("connection reset"));

    const res = await postJson("/upload/audio/confirm", confirmBody());

    expect(res.status).toBe(500);
    expect(mockSendEvent).not.toHaveBeenCalled();
  });
});

describe("POST /upload/youtube", () => {
  const VIDEO_ID = "dQw4w9WgXcQ";
  const YT_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
  /** A link, with captions on, which is all the cloud takes for now. */
  const video = (youtubeUrl = YT_URL) => ({
    youtubeUrl,
    useCaptionsIfAvailable: true,
  });
  // Captured so we can assert the inserted row (e.g. youtubeVideoId) directly.
  let mockValues: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimits();
    mockValues = vi.fn().mockResolvedValue(undefined);
    mockInsert.mockReturnValue({ values: mockValues });
    mockUpdateSet.mockReturnValue({ where: vi.fn().mockResolvedValue([]) });
    mockUpdate.mockReturnValue({ set: mockUpdateSet });
    mockSendEvent.mockResolvedValue(undefined);
    mockSelectRows.mockReturnValue([]);
  });

  it("returns 401 without a session cookie", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/upload/youtube", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(video()),
    });
    expect(res.status).toBe(401);
    expect(mockInsert).not.toHaveBeenCalled();
    expect(ledger.recordConfirmedObjects).not.toHaveBeenCalled();
    expect(mockSendEvent).not.toHaveBeenCalled();
  });

  it("returns 400 for a non-YouTube URL", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/upload/youtube", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: await sessionCookieHeader("user_01"),
      },
      body: JSON.stringify(video("https://example.com/watch?v=x")),
    });
    expect(res.status).toBe(400);
    // The schema's own message must reach the client, not a generic string.
    expect(await res.json()).toEqual({ message: "Not a valid YouTube URL" });
    expect(mockSendEvent).not.toHaveBeenCalled();
  });

  it("creates a job and queues its captions with the url + userId", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/upload/youtube", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: await sessionCookieHeader("user_01"),
      },
      body: JSON.stringify(video()),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      message: string;
      source: string;
      url: string;
      audioUploadId: string;
    };
    expect(body.source).toBe("youtube");
    expect(body.url).toBe(YT_URL);
    expect(typeof body.audioUploadId).toBe("string");
    // The attachment row, then the job row.
    expect(mockInsert).toHaveBeenCalledTimes(2);
    // The row keeps the video, so a later request for it reuses this one.
    expect(mockValues).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "youtube",
        youtubeVideoId: VIDEO_ID,
      }),
    );
    // Only captions, so there's no audio to put on record.
    expect(ledger.recordConfirmedObjects).not.toHaveBeenCalled();
    expect(mockSendEvent).toHaveBeenCalledWith(
      "yt_fetch_captions_single_consumer",
      {
        audioUploadId: body.audioUploadId,
        url: YT_URL,
        userId: "user_01",
      },
    );
  });

  it("fails the job when its fetch publish doesn't go through", async () => {
    mockSendEvent.mockRejectedValueOnce(new Error("broker down"));

    const res = await (
      await createApp()
    ).request("http://localhost/upload/youtube", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: await sessionCookieHeader("user_01"),
      },
      body: JSON.stringify(video()),
    });

    expect(res.status).toBe(500);
    expect(mockUpdateSet).toHaveBeenCalledWith({
      status: "failed",
      error: "Could not be queued for processing",
    });
  });

  it.each([
    ["off", { useCaptionsIfAvailable: false }],
    ["left out", {}],
  ])("refuses a video with captions %s", async (_, captions) => {
    for (let i = 0; i < 12; i++) {
      const res = await postJson("/upload/youtube", {
        youtubeUrl: YT_URL,
        ...captions,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ message: CAPTIONS_ONLY });
    }
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockSendEvent).not.toHaveBeenCalled();
    // Nor do they count toward the day's videos.
    expect((await postJson("/upload/youtube", video())).status).toBe(200);
  });

  it("lets each user add ten videos a day", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await postJson("/upload/youtube", video())).status).toBe(200);
    }

    const refused = await postJson("/upload/youtube", video());
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { message: string }).message).toMatch(
      /^You can add 10 YouTube videos a day/,
    );
    expect((await postJson("/upload/youtube", video(), "user_02")).status).toBe(
      200,
    );
  });

  it("doesn't count a link it refuses toward the day's videos", async () => {
    for (let i = 0; i < 12; i++) {
      const res = await postJson(
        "/upload/youtube",
        video("https://www.youtube.com/@somechannel"),
      );
      expect(res.status).toBe(400);
    }

    expect((await postJson("/upload/youtube", video())).status).toBe(200);
  });

  it("returns 400 for a YouTube link that isn't to one video", async () => {
    const res = await postJson(
      "/upload/youtube",
      video("https://www.youtube.com/@somechannel"),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: "Not a valid YouTube URL" });
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("gives a client no say in the transcription model", async () => {
    const res = await postJson("/upload/youtube", {
      ...video(),
      transcriptModelId: "nova-3-pharma",
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { audioUploadId: string };
    expect(JSON.stringify(mockValues.mock.calls)).not.toContain(
      "nova-3-pharma",
    );
    expect(mockSendEvent).toHaveBeenCalledWith(
      "yt_fetch_captions_single_consumer",
      {
        audioUploadId: body.audioUploadId,
        url: YT_URL,
        userId: "user_01",
      },
    );
  });

  it("queues only the video, not the rest of the link", async () => {
    const res = await postJson(
      "/upload/youtube",
      video(`https://youtu.be/${VIDEO_ID}?list=PL123&t=90`),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { audioUploadId: string };
    expect(mockSendEvent).toHaveBeenCalledWith(
      "yt_fetch_captions_single_consumer",
      {
        audioUploadId: body.audioUploadId,
        url: YT_URL,
        userId: "user_01",
      },
    );
  });

  it("reuses a transcript the video already has instead of fetching it", async () => {
    const transcript = {
      content: "[00:00] Never gonna give you up",
      segments: [{ start: 0, end: 2, text: "Never gonna give you up" }],
      language: "en",
      // The video's captions, which this request takes.
      fromCaptions: true,
      charCount: 31,
    };
    // The person has no job for it; someone else has its transcript.
    mockSelectRows
      .mockReturnValueOnce([])
      .mockReturnValueOnce([{ name: "Rick Astley Song", transcript }]);

    const res = await postJson("/upload/youtube", {
      youtubeUrl: `https://m.youtube.com/watch?v=${VIDEO_ID}&t=12`,
      useCaptionsIfAvailable: true,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { audioUploadId: string };
    // The job starts out completed, with its own copy of the transcript and
    // the name it was given.
    expect(mockValues).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentId: body.audioUploadId,
        fileName: "Rick Astley Song",
      }),
    );
    expect(mockValues).toHaveBeenCalledWith(
      expect.objectContaining({
        audioUploadId: body.audioUploadId,
        source: "youtube",
        youtubeVideoId: VIDEO_ID,
        status: "completed",
      }),
    );
    expect(mockValues).toHaveBeenCalledWith({
      audioUploadId: body.audioUploadId,
      ...transcript,
    });
    // Nothing is fetched.
    expect(mockSendEvent).not.toHaveBeenCalled();
    expect(ledger.recordConfirmedObjects).not.toHaveBeenCalled();
  });

  it("hands back the source the person already has for the video", async () => {
    mockSelectRows.mockReturnValueOnce([{ audioUploadId: "their-own-job" }]);

    const res = await postJson("/upload/youtube", {
      youtubeUrl: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
      useCaptionsIfAvailable: true,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ audioUploadId: "their-own-job" });
    // No second job, and nothing fetched.
    expect(mockValues).not.toHaveBeenCalled();
    expect(mockSendEvent).not.toHaveBeenCalled();
  });
});
