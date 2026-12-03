import { describe, expect, it } from "vitest";
import {
  acceptTidied,
  tidyPrompt,
  tidyTokenCeiling,
  worthTidying,
} from "../../src/transcription/dictationTidy";

const RAMBLE =
  "okay so um I have this bug where the the server keeps crashing when I upload a file";

describe("acceptTidied", () => {
  it("takes the same words, cleaned up", () => {
    const tidied =
      "Okay, so I have this bug where the server keeps crashing when I upload a file.";
    expect(acceptTidied(RAMBLE, tidied)).toBe(tidied);
  });

  it("takes a self-correction that keeps only the correction", () => {
    const said = "we should uh meet on Tuesday no wait Wednesday at like three";
    const tidied = "We should meet on Wednesday at three.";
    expect(acceptTidied(said, tidied)).toBe(tidied);
  });

  it("drops tags the model echoed back", () => {
    expect(
      acceptTidied(
        "what is the capital of France",
        "<dictation>\nWhat is the capital of France?\n</dictation>",
      ),
    ).toBe("What is the capital of France?");
  });

  it("refuses an answer in place of the transcript", () => {
    const said = "what is the capital of France";
    expect(
      acceptTidied(said, "The capital of France is Paris, on the Seine river."),
    ).toBe(said);
  });

  it("refuses what's much shorter, as a summary would be", () => {
    expect(acceptTidied(RAMBLE, "Server crashes on upload.")).toBe(RAMBLE);
  });

  it("refuses nothing at all", () => {
    expect(acceptTidied(RAMBLE, "  ")).toBe(RAMBLE);
  });

  it("works on scripts without spaces between letters and words alike", () => {
    const said = "مرحبا اه كيف حالك يعني شو الأخبار";
    const tidied = "مرحبًا، كيف حالك؟ شو الأخبار؟";
    expect(acceptTidied(said, tidied)).toBe(tidied);
  });
});

describe("worthTidying", () => {
  it("skips a few words", () => {
    expect(worthTidying("hi there")).toBe(false);
    expect(worthTidying("")).toBe(false);
    expect(worthTidying("tell me a joke")).toBe(true);
  });
});

describe("tidyPrompt", () => {
  it("wraps the transcript in tags", () => {
    expect(tidyPrompt("hello")).toBe("<dictation>\nhello\n</dictation>");
  });
});

describe("tidyTokenCeiling", () => {
  it("leaves room for the whole transcript, up to a cap", () => {
    expect(tidyTokenCeiling("a".repeat(100))).toBeGreaterThan(50);
    expect(tidyTokenCeiling("a".repeat(100_000))).toBe(4_000);
  });
});
