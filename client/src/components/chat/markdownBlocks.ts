/** A fence opening or closing a code block, with up to three spaces before it. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * A link reference or footnote definition. Either can be used blocks away
 * from where it's defined, so a reply with one is parsed whole.
 */
const DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m;

/**
 * A line that, after a blank line, can still belong to the block above: an
 * indented line, or a list item continuing a list.
 */
const CONTINUES_BLOCK = /^(?:[ \t]|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$))/;

/**
 * Splits markdown into top-level blocks that parse the same on their own as
 * they do together, so a streaming reply re-parses only its last block per
 * frame. A split falls only at a blank line, outside a code fence, before a
 * line that can't continue what came before; text with definitions isn't
 * split at all.
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  if (DEFINITION.test(markdown)) return [markdown];

  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  let afterBlank = false;

  for (const line of markdown.split("\n")) {
    if (
      fence === null &&
      afterBlank &&
      line.trim() !== "" &&
      !CONTINUES_BLOCK.test(line)
    ) {
      blocks.push(current.join("\n"));
      current = [];
    }
    current.push(line);

    const marker = FENCE.exec(line)?.[1];
    if (fence === null) {
      if (marker) fence = marker;
    } else if (
      marker &&
      marker[0] === fence[0] &&
      marker.length >= fence.length &&
      line.trim() === marker
    ) {
      fence = null;
    }
    afterBlank = fence === null && line.trim() === "";
  }
  blocks.push(current.join("\n"));
  return blocks;
}
