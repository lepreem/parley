import { existsSync, readFileSync } from "node:fs";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockDictateAI, mockTidyDictation, mockHelper } = vi.hoisted(() => ({
  mockDictateAI: vi.fn(),
  mockTidyDictation: vi.fn(),
  mockHelper: vi.fn(),
}));
vi.mock("../../core/ai/ai_transcribe_client", () => ({
  dictateAI: mockDictateAI,
}));
vi.mock("../../core/ai/ai_chat_client", () => ({
  tidyDictation: mockTidyDictation,
}));
vi.mock("../../api/src/memory", () => ({
  memory: { chatCatalog: { helper: mockHelper } },
}));

const HELPER = { model: "haiku", effort: "none" };

import { speechRouter } from "../../api/src/routes/speech.router";

const app = new Hono();
app.route("/speech", speechRouter);

const post = () =>
  app.request("/speech/transcribe", {
    method: "POST",
    headers: { "Content-Type": "audio/webm" },
    body: new Uint8Array([1, 2, 3]),
  });

beforeEach(() => {
  mockDictateAI.mockReset();
  mockTidyDictation.mockReset();
  mockTidyDictation.mockImplementation(async (text: string) => text);
  mockHelper.mockReset();
  mockHelper.mockResolvedValue(HELPER);
});

describe("POST /speech/transcribe", () => {
  it("transcribes the recording and answers with the text", async () => {
    let sawBytes: number[] = [];
    mockDictateAI.mockImplementation(async (audioPath: string) => {
      sawBytes = [...readFileSync(audioPath)];
      return "Hello.";
    });

    const response = await post();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "Hello." });
    expect(sawBytes).toEqual([1, 2, 3]);
  });

  it("answers with the transcript tidied on the helper model", async () => {
    mockDictateAI.mockResolvedValue("um so hello there");
    mockTidyDictation.mockResolvedValue("So hello there.");

    const response = await post();

    expect(await response.json()).toEqual({ text: "So hello there." });
    expect(mockTidyDictation).toHaveBeenCalledWith(
      "um so hello there",
      HELPER,
      expect.any(AbortSignal),
    );
  });

  it("answers with the transcript as it came when tidying fails", async () => {
    mockDictateAI.mockResolvedValue("um so hello there");
    mockTidyDictation.mockRejectedValue(new Error("claude broke"));

    const response = await post();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "um so hello there" });
  });

  it("answers with the transcript as it came when no program can chat", async () => {
    mockDictateAI.mockResolvedValue("um so hello there");
    mockHelper.mockRejectedValue(new Error("Claude Code: not installed"));

    const response = await post();

    expect(await response.json()).toEqual({ text: "um so hello there" });
  });

  it("leaves no file behind, even when transcription fails", async () => {
    let audioPath = "";
    mockDictateAI.mockImplementation(async (path: string) => {
      audioPath = path;
      throw new Error("whisper broke");
    });

    const response = await post();

    expect(response.status).toBe(500);
    expect(audioPath).not.toBe("");
    expect(existsSync(audioPath)).toBe(false);
  });
});
