import { describe, expect, it } from "vitest";
import { separateSections } from "./reasoningText";

describe("separateSections", () => {
  it("starts a new paragraph at a heading run onto the last sentence", () => {
    expect(
      separateSections("**Plan**\n\nFirst step.**Check**\n\nThen this."),
    ).toBe("**Plan**\n\nFirst step.\n\n**Check**\n\nThen this.");
  });

  it("leaves bold text inside a sentence and closing bold alone", () => {
    const text = "This is **key** here. **Done.**\n\nNext.";
    expect(separateSections(text)).toBe(text);
  });
});
