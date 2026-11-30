import { beforeEach, describe, expect, it, vi } from "vitest";

const audioUploadId = "550e8400-e29b-41d4-a716-446655440000";
const claimToken = "7d0f1a52-5c4b-4f4e-9d4a-2f1d5f9f3c11";

const mocks = vi.hoisted(() => ({
  claimAudioJob: vi.fn(),
  saveCompletedTranscript: vi.fn(),
  generateTitle: vi.fn(),
  sendEvent: vi.fn(),
}));

vi.mock("../../src/data", () => ({
  jobs: { claimAudioJob: mocks.claimAudioJob },
  transcripts: { saveCompletedTranscript: mocks.saveCompletedTranscript },
}));

vi.mock("../../src/ai", () => ({
  chat: { generateTitle: mocks.generateTitle },
}));

vi.mock("../../src/sse/hub", () => ({
  eventHub: { send: mocks.sendEvent },
}));

import { completeAudioJob } from "../../src/transcription/audioJob";

const delivery = { attempt: 1, lastAttempt: false, redelivered: false };
const transcript = {
  segments: [{ start: 0, end: 2, text: "We're here at the zoo." }],
  language: "en",
  fromCaptions: true,
};

function claim(source: "audio" | "video" | "youtube") {
  mocks.claimAudioJob.mockResolvedValue({
    audioUploadId,
    userId: "user_01",
    claimToken,
    source,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.saveCompletedTranscript.mockResolvedValue(true);
});

describe("completeAudioJob naming the source", () => {
  it("names a YouTube video's source from what's said in it", async () => {
    claim("youtube");
    mocks.generateTitle.mockResolvedValue("A Day at the Zoo");

    await completeAudioJob(audioUploadId, delivery, async () => transcript);

    expect(mocks.generateTitle).toHaveBeenCalledWith(
      "transcript",
      "[0:00] We're here at the zoo.",
      { tier: "free" },
    );
    expect(mocks.saveCompletedTranscript).toHaveBeenCalledWith(
      audioUploadId,
      transcript,
      claimToken,
      "A Day at the Zoo",
    );
  });

  it("keeps the placeholder, and still saves, when naming fails", async () => {
    claim("youtube");
    mocks.generateTitle.mockRejectedValue(new Error("OpenRouter is down"));

    await completeAudioJob(audioUploadId, delivery, async () => transcript);

    expect(mocks.saveCompletedTranscript).toHaveBeenCalledWith(
      audioUploadId,
      transcript,
      claimToken,
      undefined,
    );
    expect(mocks.sendEvent).toHaveBeenCalledWith("user_01", "jobUpdated", {
      audioUploadId,
    });
  });

  it.each(["audio", "video"] as const)(
    "leaves an uploaded %s file the name it came with",
    async (source) => {
      claim(source);

      await completeAudioJob(audioUploadId, delivery, async () => transcript);

      expect(mocks.generateTitle).not.toHaveBeenCalled();
      expect(mocks.saveCompletedTranscript).toHaveBeenCalledWith(
        audioUploadId,
        transcript,
        claimToken,
        undefined,
      );
    },
  );
});
