/** Inline markers that read as stray symbols until their closing half arrives. */
const MARKER = /\*\*|~~|`|\*|\[|\]\(|\)/g;

/** A fence line opening or closing a code block. */
const FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})/;

/** A list bullet's star, which isn't emphasis. */
const BULLET = /^\s*\*\s/;

/**
 * Where to stop revealing `text` at, given the reveal has reached `at`: on
 * the end of a word, and never between the halves of `**bold**`, `*em*`,
 * `~~strike~~`, `` `code` `` or `[a link](url)`. If the closing half is
 * already in `text` the cut moves past it, so the whole span shows at once;
 * if it hasn't arrived yet, on the line still being written while `text` is
 * `live`, the cut moves back before the opening half. On a finished line, or
 * in finished text, an unclosed marker is just a symbol and holds nothing
 * back.
 * Code blocks are left alone: everything in them is literal.
 */
export function revealCut(text: string, at: number, live: boolean): number {
  if (at >= text.length && !live) return text.length;
  if (at <= 0) return 0;

  let cut = at;
  // Finish the word, so text grows a word at a time rather than a letter.
  while (cut < text.length && !/\s/.test(text[cut] as string)) cut++;

  const lineStart = text.lastIndexOf("\n", cut - 1) + 1;
  if (insideFence(text, lineStart)) return cut;

  let lineEnd = text.indexOf("\n", cut);
  if (lineEnd < 0) lineEnd = text.length;
  const line = text.slice(lineStart, lineEnd);
  const open = openMarkerAt(line, cut - lineStart);
  if (!open) return cut;

  const close = closingIndex(line, open, cut - lineStart);
  if (close >= 0) return revealCut(text, lineStart + close, live);
  return live && lineEnd === text.length ? lineStart + open.index : cut;
}

/** Whether `index`, the start of a line, sits inside an open code fence. */
function insideFence(text: string, index: number): boolean {
  let open = false;
  let start = 0;
  while (start < index) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    if (FENCE_LINE.test(text.slice(start, end))) open = !open;
    start = end + 1;
  }
  return open;
}

type OpenMarker = {
  token: "**" | "~~" | "`" | "*" | "[" | "](";
  /** Where the span starts: a link's opening bracket, even in its address. */
  index: number;
};

/** The innermost inline span left open at `cut` in `line`, if any. */
function openMarkerAt(line: string, cut: number): OpenMarker | null {
  const stack: OpenMarker[] = [];
  const from = BULLET.test(line) ? line.indexOf("*") + 1 : 0;
  MARKER.lastIndex = from;
  for (let match = MARKER.exec(line); match; match = MARKER.exec(line)) {
    if (match.index >= cut) break;
    const token = match[0];
    const top = stack[stack.length - 1];
    // Inside code or a link's address, only its own closer counts.
    if (top?.token === "`" || top?.token === "](") {
      if (token === (top.token === "`" ? "`" : ")")) stack.pop();
      continue;
    }
    if (token === "](" || token === ")") {
      // A link's text is done; its address is open until the bracket.
      if (token === "](" && top?.token === "[") {
        stack[stack.length - 1] = { token, index: top.index };
      }
      continue;
    }
    if (token === "[") {
      stack.push({ token, index: match.index });
    } else if (top?.token === token) {
      stack.pop();
    } else if (
      token === "`" ||
      !/\s/.test(line[match.index + token.length] ?? " ")
    ) {
      // A star or tilde with a space after it can't open a span: 2 * 3.
      stack.push({ token: token as OpenMarker["token"], index: match.index });
    }
  }
  return stack[stack.length - 1] ?? null;
}

/** Where `open` is closed after `cut` in `line`, just past the closer, or -1. */
function closingIndex(line: string, open: OpenMarker, cut: number): number {
  if (open.token === "[" || open.token === "](") {
    const target = open.token === "[" ? line.indexOf("](", cut) : cut;
    if (target < 0) return -1;
    const end = line.indexOf(")", target);
    return end < 0 ? -1 : end + 1;
  }
  const end = line.indexOf(open.token, cut);
  return end < 0 ? -1 : end + open.token.length;
}
