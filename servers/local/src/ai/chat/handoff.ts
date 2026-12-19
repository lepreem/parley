import type { ChatContentPart, ChatImage, NewMessage } from "./chatAdapter";
import { partsOf } from "./chatAdapter";

/**
 * A message the program's session doesn't hold, as the chat shows it: written
 * while another program ran the chat, or before the app kept sessions.
 * Transcripts are already in `content`, as the turn that sent it had them.
 */
export type MissedTurn = {
  role: "user" | "assistant";
  content: string;
  /** The model that wrote a reply; null for the person's messages. */
  model: string | null;
  images: ChatImage[];
};

const INTRO =
  "These are the earlier messages in this chat that your session doesn't " +
  "hold, oldest first: other models answered them, or they came before your " +
  "session began. A reply's model attribute says which model wrote it. Only " +
  "the text of each reply was kept, not the tools that model used. The " +
  "person's new message follows.";

/**
 * The turn's message with the messages the program missed ahead of it, so a
 * chat can move to another program, or come back to one, without losing what
 * was said. The program's session keeps them from then on, and handles them
 * as it handles anything else in its context; nothing is trimmed here.
 */
export function withMissedTurns(
  missed: readonly MissedTurn[],
  message: NewMessage,
): NewMessage {
  if (missed.length === 0) return message;

  const parts: ChatContentPart[] = [];
  let text = `${INTRO}\n\n<earlier_messages>\n`;
  for (const turn of missed) {
    const model = turn.model ? ` model="${turn.model}"` : "";
    text += `<message role="${turn.role}"${model}>\n${turn.content}\n`;
    if (turn.images.length > 0) {
      parts.push({ type: "text", text });
      for (const image of turn.images) parts.push({ type: "image", ...image });
      text = "";
    }
    text += "</message>\n";
  }
  text += "</earlier_messages>\n\n";

  const [first, ...rest] = partsOf(message);
  if (first?.type === "text") {
    parts.push({ type: "text", text: text + first.text }, ...rest);
  } else {
    parts.push({ type: "text", text }, ...partsOf(message));
  }

  return parts.every((part) => part.type === "text")
    ? parts.map((part) => part.text).join("")
    : parts;
}
