import { describe, expect, it } from "vitest";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { splitMarkdownBlocks } from "./markdownBlocks";

/**
 * Whole text puts a newline between top-level blocks, which the browser lays
 * out as nothing; the comparison drops it.
 */
function tidy(html: string) {
  return html.replace(/>\n</g, "><");
}

function render(markdown: string) {
  return tidy(
    renderToStaticMarkup(
      createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, markdown),
    ),
  );
}

function renderBlocks(markdown: string) {
  return tidy(
    renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        ...splitMarkdownBlocks(markdown).map((block, index) =>
          createElement(
            ReactMarkdown,
            { key: index, remarkPlugins: [remarkGfm] },
            block,
          ),
        ),
      ),
    ),
  );
}

const SAMPLES: Record<string, string> = {
  paragraphs: "One.\n\nTwo **bold**.\n\n\nThree.",
  headings: "# Title\n\nIntro.\n\n## Part\n\nBody\ncontinued.",
  "loose list": "- a\n\n- b\n\n  more of b\n\n- c\n\nAfter.",
  "ordered list": "1. one\n2. two\n\n3. three\n\nDone.",
  "nested list": "- a\n  - a1\n\n    a1 more\n- b\n\nEnd.",
  "fenced code with blank lines":
    "Code:\n\n```c\nint main() {\n\n  return 0;\n}\n```\n\nAfter.",
  "tilde fence": "~~~\nx\n\ny\n~~~\n\nz",
  "unclosed fence": "Text\n\n```js\nconst a = 1;\n\nconst b",
  "fence inside a list":
    "1. Step:\n\n   ```sh\n   ls\n\n   pwd\n   ```\n\n2. Next",
  table: "| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter.",
  blockquote: "> quote\n>\n> more\n\nAfter.\n\n> second",
  "thematic break": "Above\n\n---\n\nBelow",
  "bold line after blank": "Intro\n\n**Bold start** of a line.",
  "indented code": "Para\n\n    code line\n\n    more code\n\nAfter",
  "link reference": "See [docs][1].\n\nMore.\n\n[1]: https://example.com",
  footnote: "Claim.[^a]\n\nMore.\n\n[^a]: Source.",
  "streaming tail": "Para one.\n\nPara two is still being wr",
  "html-ish": "Text <b>x</b>\n\nMore",
};

describe("splitMarkdownBlocks", () => {
  for (const [name, markdown] of Object.entries(SAMPLES)) {
    it(`renders ${name} the same split as whole`, () => {
      expect(renderBlocks(markdown)).toBe(render(markdown));
    });
  }

  it("splits at blank lines between blocks", () => {
    expect(splitMarkdownBlocks("a\n\nb\n\n# c")).toEqual(["a\n", "b\n", "# c"]);
  });

  it("keeps a code block with blank lines whole", () => {
    expect(splitMarkdownBlocks("```\na\n\nb\n```\n\nc")).toEqual([
      "```\na\n\nb\n```\n",
      "c",
    ]);
  });

  it("doesn't split text with definitions", () => {
    const markdown = "a [x][1]\n\n[1]: https://example.com";
    expect(splitMarkdownBlocks(markdown)).toEqual([markdown]);
  });
});
