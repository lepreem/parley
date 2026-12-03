import type { MessageTranscript, ReplyActivity } from "../../api/messages";

export type TurnImage = {
  imageUploadId: string;
  fileName: string;
  url: string;
};

/**
 * The turn being answered right now. It stands in for the pair the server will
 * persist, so the conversation reads the same before and after the refetch.
 */
export type PendingTurn = {
  /** An edit: this message and everything after it are being replaced. */
  replacesMessageId: string | null;
  content: string;
  images: TurnImage[];
  transcripts: MessageTranscript[];
  assistantContent: string;
  /** What the reply is doing on the web, until its next words come. */
  activity?: ReplyActivity;
  /** What the model has thought aloud so far, ahead of its answer. */
  reasoning?: string;
  /**
   * The turn didn't take and the chat is being reloaded. Nothing stands in
   * for it, and the turns an edit replaced stay hidden until the reload shows
   * what the server kept, rather than flashing back in the meantime.
   */
  reloading: boolean;
  /** The reply has started, so the stop button can reach it. */
  stoppable: boolean;
  /**
   * Another tab or an earlier visit sent this turn, so its reply isn't
   * streaming here: what's shown is how far it had got, until it's saved.
   */
  elsewhere?: boolean;
  /**
   * The turn's message is a background tool's result, by the tool's name:
   * the server started this reply itself, with nobody sending anything.
   */
  toolResultOf?: string;
};
