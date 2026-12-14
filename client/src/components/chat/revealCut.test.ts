import { describe, expect, it } from "vitest";
import { revealCut } from "./revealCut";

describe("revealCut", () => {
  it("finishes the word it lands in", () => {
    expect(revealCut("hello wonderful world", 8, true)).toBe(15);
  });

  it("shows everything at the end of finished text", () => {
    expect(revealCut("a **b", 5, false)).toBe(5);
  });

  it("holds back an unclosed span at the end of live text", () => {
    expect(revealCut("a **b", 5, true)).toBe(2);
  });

  it("treats an unclosed span in finished text as literal", () => {
    expect(revealCut("a **b c", 3, false)).toBe(5);
  });

  it("jumps past a bold span whose closer has arrived", () => {
    const text = "This is **very bold** text";
    expect(revealCut(text, 11, true)).toBe(text.indexOf(" text"));
  });

  it("holds back an unclosed span on the line being written", () => {
    const text = "This is **very bo";
    expect(revealCut(text, 12, true)).toBe(text.indexOf("**"));
  });

  it("doesn't hold back on a finished line with a stray marker", () => {
    const text = "A *literal star\nnext line";
    expect(revealCut(text, 5, true)).toBe(text.indexOf(" star"));
  });

  it("doesn't treat a spaced star as emphasis", () => {
    const text = "2 * 3 = 6 and so on";
    expect(revealCut(text, 6, true)).toBe(7);
  });

  it("doesn't treat a list bullet as emphasis", () => {
    const text = "* item one and two";
    expect(revealCut(text, 5, true)).toBe(6);
  });

  it("holds back a link until its address closes", () => {
    const text = "See [the docs](https://exa";
    expect(revealCut(text, 8, true)).toBe(text.indexOf("["));
    expect(revealCut(text, 20, true)).toBe(text.indexOf("["));
  });

  it("shows a whole link once it's complete", () => {
    const text = "See [the docs](https://example.com) now";
    expect(revealCut(text, 8, true)).toBe(text.indexOf(" now"));
  });

  it("ignores stars inside inline code", () => {
    const text = "Run `a * b` then go";
    expect(revealCut(text, 7, true)).toBe(text.indexOf(" then"));
  });

  it("leaves code blocks literal", () => {
    const text = "```\nconst a = **b\n```";
    expect(revealCut(text, 15, true)).toBe(text.indexOf("\n```"));
  });
});
