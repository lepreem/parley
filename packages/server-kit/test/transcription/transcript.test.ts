import { describe, expect, it } from "vitest";
import {
  durationOf,
  formatTimestamp,
  paragraphsOf,
  transcriptText,
} from "@parley/server-kit/transcription/transcript";

describe("durationOf", () => {
  it("runs to the end of the last thing said, whatever the order", () => {
    expect(
      durationOf([
        { start: 0, end: 12.5, text: "a" },
        { start: 3, end: 7, text: "b" },
      ]),
    ).toBe(12.5);
  });

  it("is null with nothing to go by", () => {
    expect(durationOf([])).toBeNull();
    expect(durationOf(null)).toBeNull();
  });
});

describe("formatTimestamp", () => {
  it("writes minutes and seconds under an hour, and hours past one", () => {
    expect(formatTimestamp(0)).toBe("0:00");
    expect(formatTimestamp(65.9)).toBe("1:05");
    expect(formatTimestamp(3723)).toBe("1:02:03");
  });
});

describe("paragraphsOf", () => {
  it("joins segments until a long enough pause", () => {
    expect(
      paragraphsOf([
        { start: 0, end: 1, text: " Hello" },
        { start: 1.5, end: 2, text: "there." },
        { start: 5, end: 6, text: "Next." },
      ]),
    ).toEqual([
      { start: 0, end: 2, text: "Hello there." },
      { start: 5, end: 6, text: "Next." },
    ]);
  });

  it("ends a long paragraph at a sentence end", () => {
    const sentence = "word ".repeat(100).trim() + ".";
    const paragraphs = paragraphsOf([
      { start: 0, end: 30, text: sentence },
      { start: 30, end: 31, text: "after" },
    ]);
    expect(paragraphs.map((paragraph) => paragraph.start)).toEqual([0, 30]);
  });

  it("ends an unpunctuated paragraph once it's far too long", () => {
    const words = Array.from({ length: 400 }, (_, i) => ({
      start: i,
      end: i + 1,
      text: "word",
    }));
    const paragraphs = paragraphsOf(words);
    expect(paragraphs.length).toBeGreaterThan(1);
    expect(
      paragraphs.every((paragraph) => paragraph.text.length <= 1_005),
    ).toBe(true);
  });

  it("drops segments with no text", () => {
    expect(paragraphsOf([{ start: 0, end: 1, text: "  " }])).toEqual([]);
  });
});

describe("transcriptText", () => {
  it("starts each paragraph with when it was said", () => {
    expect(
      transcriptText([
        { start: 0, end: 1, text: "First." },
        { start: 125, end: 126, text: "Second." },
      ]),
    ).toBe("[0:00] First.\n\n[2:05] Second.");
  });

  it("says who speaks, from 1, when more than one person does", () => {
    expect(
      transcriptText([
        { start: 0, end: 1, text: "Ready?", speaker: 0 },
        // No pause, but someone else: a new paragraph.
        { start: 1.1, end: 2, text: "Yes.", speaker: 1 },
        { start: 2.1, end: 3, text: "Go.", speaker: 0 },
      ]),
    ).toBe(
      "[0:00] Speaker 1: Ready?\n\n[0:01] Speaker 2: Yes.\n\n[0:02] Speaker 1: Go.",
    );
  });

  it("names no one when one person speaks throughout", () => {
    expect(
      transcriptText([
        { start: 0, end: 1, text: "Alone.", speaker: 0 },
        { start: 5, end: 6, text: "Still.", speaker: 0 },
      ]),
    ).toBe("[0:00] Alone.\n\n[0:05] Still.");
  });

  it("is empty when nothing was said", () => {
    expect(transcriptText([])).toBe("");
  });
});
