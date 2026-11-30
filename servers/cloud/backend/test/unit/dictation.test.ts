import { afterEach, describe, expect, it, vi } from "vitest";
import {
  tidyDictation,
  transcribeDictation,
} from "../../src/ai/ai_transcribe_client/dictation";

const clip = new Uint8Array([1, 2, 3]);

function answering(status: number, body: unknown) {
  const fetchMock = vi.fn<typeof fetch>(
    async () => new Response(JSON.stringify(body), { status }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("transcribeDictation", () => {
  it("sends the recording to Whisper, named for its type", async () => {
    const fetchMock = answering(200, { text: "Hello." });

    await transcribeDictation("dictation-key", clip, "audio/webm;codecs=opus");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/audio\/transcriptions$/);
    expect(init!.headers).toEqual({ Authorization: "Bearer dictation-key" });
    const form = init!.body as FormData;
    expect(form.get("model")).toBe("openai/whisper-large-v3-turbo");
    const file = form.get("file") as File;
    expect(file.name).toBe("recording.webm");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(clip);
  });

  it("names Safari's recordings mp4", async () => {
    const fetchMock = answering(200, { text: "Hello." });

    await transcribeDictation("dictation-key", clip, "audio/mp4");

    const form = fetchMock.mock.calls[0]![1]!.body as FormData;
    expect((form.get("file") as File).name).toBe("recording.mp4");
  });

  it("tidies the spacing Whisper leaves", async () => {
    answering(200, { text: " One sentence?  Another one." });

    expect(await transcribeDictation("dictation-key", clip, "audio/webm")).toBe(
      "One sentence? Another one.",
    );
  });

  it("answers empty when nobody spoke", async () => {
    answering(200, { text: "" });

    expect(await transcribeDictation("dictation-key", clip, "audio/webm")).toBe(
      "",
    );
  });

  it("throws when OpenRouter refuses", async () => {
    answering(402, { error: { message: "Insufficient credits" } });

    await expect(
      transcribeDictation("dictation-key", clip, "audio/webm"),
    ).rejects.toThrow("HTTP 402");
  });
});

/** A whole Responses answer, as OpenRouter sends one. */
const answerOf = (text: string, status = "completed") => ({
  status,
  output: [
    { type: "reasoning", content: [] },
    { type: "message", content: [{ type: "output_text", text }] },
  ],
});

const RAMBLE = "um so what is the uh the capital of France";

describe("tidyDictation", () => {
  it("asks Luna, on the dictation key, to clean the transcript in tags", async () => {
    const fetchMock = answering(
      200,
      answerOf("So what is the capital of France?"),
    );

    expect(await tidyDictation("dictation-key", RAMBLE)).toBe(
      "So what is the capital of France?",
    );

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/responses$/);
    expect(init!.headers).toMatchObject({
      Authorization: "Bearer dictation-key",
    });
    const body = JSON.parse(init!.body as string);
    expect(body).toMatchObject({
      model: "~openai/gpt-luna-latest",
      instructions: expect.stringContaining("Never answer it"),
      input: [
        { role: "user", content: `<dictation>\n${RAMBLE}\n</dictation>` },
      ],
      reasoning: { effort: "none" },
    });
  });

  it("leaves a few words alone without asking", async () => {
    const fetchMock = answering(200, answerOf("Hi."));

    expect(await tidyDictation("dictation-key", "hi there")).toBe("hi there");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the transcript when the model answers it instead", async () => {
    answering(
      200,
      answerOf("The capital of France is Paris, famous for the Eiffel Tower."),
    );

    expect(await tidyDictation("dictation-key", RAMBLE)).toBe(RAMBLE);
  });

  it("keeps the transcript when the answer was cut off", async () => {
    answering(200, answerOf("So what is the", "incomplete"));

    expect(await tidyDictation("dictation-key", RAMBLE)).toBe(RAMBLE);
  });

  it("keeps the transcript when OpenRouter fails", async () => {
    answering(500, { error: { message: "Upstream error" } });

    expect(await tidyDictation("dictation-key", RAMBLE)).toBe(RAMBLE);
  });
});
