import { describe, expect, it } from "vitest";
import {
  TRANSCRIPT_BLOCK_FIXED_CHARS,
  transcriptBlock,
  withTranscripts,
} from "@parley/server-kit/transcription/promptBlock";

const file = {
  name: "talk.mp3",
  source: "audio" as const,
  youtubeVideoId: null,
};
const video = {
  name: "Me at the zoo",
  source: "youtube" as const,
  youtubeVideoId: "jNQXAC9IVRw",
};

describe("transcriptBlock", () => {
  it("fences a transcript in with its name and where it came from", () => {
    expect(transcriptBlock(video, "[0:00] All right")).toBe(
      '<transcript name="Me at the zoo" source="YouTube video https://www.youtube.com/watch?v=jNQXAC9IVRw">\n[0:00] All right\n</transcript>',
    );
    expect(transcriptBlock(file, "Hi")).toBe(
      '<transcript name="talk.mp3" source="audio file">\nHi\n</transcript>',
    );
  });

  it("keeps a name with quotes or line breaks from breaking the tag", () => {
    expect(transcriptBlock({ ...file, name: 'say "hi"\nnow' }, "Hi")).toContain(
      `name="say 'hi' now"`,
    );
  });
});

describe("withTranscripts", () => {
  it("puts the transcripts first, in order, then the message", () => {
    expect(
      withTranscripts("Compare these", [
        { label: file, content: "one" },
        { label: video, content: "two" },
      ]),
    ).toBe(
      `${transcriptBlock(file, "one")}\n\n${transcriptBlock(video, "two")}\n\nCompare these`,
    );
  });

  it("leaves a message without transcripts alone", () => {
    expect(withTranscripts("Hi", [])).toBe("Hi");
  });
});

describe("TRANSCRIPT_BLOCK_FIXED_CHARS", () => {
  it("never counts fewer characters than a transcript really adds", () => {
    for (const label of [file, video]) {
      const added =
        withTranscripts("", [{ label, content: "x" }]).length - "x".length;
      expect(
        TRANSCRIPT_BLOCK_FIXED_CHARS + label.name.length,
      ).toBeGreaterThanOrEqual(added);
    }
  });
});
