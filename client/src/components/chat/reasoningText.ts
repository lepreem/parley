/**
 * OpenAI's reasoning summaries come as sections, each opening with a bold
 * heading, but run together: the heading follows the last sentence with no
 * break, so it would read as the end of that paragraph.
 */
export function separateSections(reasoning: string): string {
  return reasoning.replace(/([.!?:)])\*\*(?=\S)/g, "$1\n\n**");
}
