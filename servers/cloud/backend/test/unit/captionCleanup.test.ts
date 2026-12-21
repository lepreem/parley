import { beforeEach, describe, expect, it, vi } from "vitest";

const complete = vi.hoisted(() => vi.fn());

vi.mock("../../src/ai", () => ({ chat: { complete } }));

import {
  acceptCleaned,
  cleanCaptions,
  cleanupPrompt,
} from "../../src/youtubeCaptions/cleanup";

const LINES = [
  "hi everyone so today we're going to talk",
  "about chat GPT and how open aai trained",
  "uh the model",
];
const CLEANED = [
  "Hi everyone. So today we're going to talk",
  "about ChatGPT and how OpenAI trained",
  "the model.",
];
const numbered = (lines: string[]) =>
  lines.map((text, i) => `${i + 1}| ${text}`).join("\n");

const segments = (lines: string[]) =>
  lines.map((text, i) => ({ start: i * 3, end: i * 3 + 3, text }));

beforeEach(() => {
  complete.mockReset();
});

describe("cleanupPrompt", () => {
  it("numbers the lines inside tags that say how many there are", () => {
    expect(cleanupPrompt(["a", "b"])).toBe(
      '<captions lines="2">\n1| a\n2| b\n</captions>',
    );
  });
});

describe("acceptCleaned", () => {
  it("takes every line back under its number", () => {
    expect(acceptCleaned(LINES, numbered(CLEANED))).toEqual(CLEANED);
  });

  it("takes lines back in any order, and an emptied line", () => {
    const answer =
      "3|\n1| Hi everyone. So today we're going to talk\n2| about ChatGPT and how OpenAI trained";
    expect(acceptCleaned(LINES, answer)).toEqual([CLEANED[0], CLEANED[1], ""]);
  });

  it.each([
    ["a line missing", numbered(CLEANED.slice(0, 2))],
    ["a line extra", `${numbered(CLEANED)}\n4| more`],
    ["a line twice", `${numbered(CLEANED)}\n2| again`],
    ["no numbered lines", "Sure! Here are the captions, corrected."],
  ])("turns away %s", (_, answer) => {
    expect(acceptCleaned(LINES, answer)).toBeNull();
  });

  it("turns away an answer to what's said rather than the words corrected", () => {
    const answer = numbered([
      "ChatGPT is a large language model developed by",
      "OpenAI that was trained with reinforcement learning from",
      "human feedback on a very large dataset.",
    ]);
    expect(acceptCleaned(LINES, answer)).toBeNull();
  });

  it("turns away a summary", () => {
    expect(acceptCleaned(LINES, "1| Intro.\n2| ChatGPT.\n3|")).toBeNull();
  });
});

describe("cleanCaptions", () => {
  const never = new AbortController().signal;

  it("corrects the text and keeps every segment's timing", async () => {
    complete.mockResolvedValue(numbered(CLEANED));

    const result = await cleanCaptions(segments(LINES), never);

    expect(result).toEqual(segments(CLEANED));
    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0]![2]).toMatchObject({
      tier: "free",
      reasoningEffort: "none",
      signal: never,
    });
  });

  it("asks again when an answer is turned away", async () => {
    complete
      .mockResolvedValueOnce(numbered(CLEANED.slice(0, 2)))
      .mockResolvedValueOnce(numbered(CLEANED));

    expect(await cleanCaptions(segments(LINES), never)).toEqual(
      segments(CLEANED),
    );
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("keeps the captions as they came when it can't correct them", async () => {
    complete
      .mockRejectedValueOnce(new Error("timed out"))
      .mockResolvedValueOnce("I can't help with that.");

    expect(await cleanCaptions(segments(LINES), never)).toEqual(
      segments(LINES),
    );
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("corrects a long video chunk by chunk, keeping a failed chunk as it was", async () => {
    const lines = Array.from({ length: 320 }, (_, i) => `line number ${i}`);
    complete.mockImplementation(async (...args: unknown[]) => {
      const [{ content }] = args[1] as { content: string }[];
      const chunk = [...content.matchAll(/^\d+\| (.*)$/gm)].map((m) => m[1]);
      // The chunk holding line 150 always answers wrongly.
      if (chunk.includes("line number 150")) return "nope";
      return numbered(
        chunk.map((text) => `Line number ${text.split(" ")[2]}.`),
      );
    });

    const result = await cleanCaptions(segments(lines), never);

    expect(complete).toHaveBeenCalledTimes(4);
    expect(result).toHaveLength(320);
    expect(result[0]).toEqual({ start: 0, end: 3, text: "Line number 0." });
    expect(result[150]!.text).toBe("line number 150");
    expect(result[299]!.text).toBe("line number 299");
    expect(result[300]!.text).toBe("Line number 300.");
    expect(result[319]).toEqual({
      start: 957,
      end: 960,
      text: "Line number 319.",
    });
  });

  it("stops asking once the job is deleted", async () => {
    const deleted = new AbortController();
    deleted.abort();

    expect(await cleanCaptions(segments(LINES), deleted.signal)).toEqual(
      segments(LINES),
    );
    expect(complete).not.toHaveBeenCalled();
  });

  it("asks nothing for no captions", async () => {
    expect(await cleanCaptions([], never)).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
  });
});
