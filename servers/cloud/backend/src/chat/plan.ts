/**
 * What the model reads for a turn, worked out from what the turn read: the
 * rules a turn has to pass, the history that fits, the pages and transcripts
 * it carries, and the prompt. Nothing here reads or writes anything: give
 * planTurn the reads and it hands back the plan, or why the turn can't run.
 *
 * planTurn at the top is the order of it. Below it: the rules, the budget
 * that decides which past turns fit, and how a turn becomes prompt text.
 */

import type { ChatModel, ReasoningEffort, TurnStats } from "@parley/contract";
import { CAPABILITIES, howToReach } from "@parley/contract/tiers";
import { chat } from "../ai";
import type * as data from "../data";
import { refusalOf } from "../middleware/auth.middleware";
import type { TurnInput } from "./turn";

/** Everything a turn reads before it's planned: turn.ts's read(). */
export type Reads = {
  /** Whether this turn holds the conversation, and if not, why not. */
  conversation: "claimed" | "changed" | "missing";
  /** False when an attachment is missing or not the user's. */
  attachmentsReserved: boolean;
  modelOffered: boolean;
  /** The chosen model, as the catalog describes it. */
  model: ChatModel | undefined;
  newTurnImages: data.images.ResolvedImage[];
  transcriptByAudioUploadId: ReadonlyMap<string, string>;
  /** Past turns that may fit, newest first. */
  historyCandidates: data.messages.HistoryCandidate[];
  /** How many of them this process already had the text of. */
  historyCachedMessages: number;
  /** A link to each history image, by its upload id. */
  imageUrlById: ReadonlyMap<string, string>;
  /** The project's instructions; "" for a chat in no project. */
  instructions: string;
};

/** A turn that can't run, with the answer the request gets instead. */
export class Rejected {
  constructor(
    readonly status: 400 | 404 | 409 | 413,
    readonly body: { message: string; maxChars?: number; chars?: number },
  ) {}
}

/** How the model is asked, and what to keep once it answers. */
export type Plan = {
  model: ChatModel | undefined;
  /** The prompt, oldest turn first, ending on the new one. */
  prompt: chat.ChatTurn[];
  instructions: string;
  /** The ceiling on the reply, thinking included. */
  maxOutputTokens: number;
  /** The new turn's transcripts, kept with its text once it's saved. */
  newTurnTranscripts: data.messages.HistoryTranscript[];
  newTurnCharCount: number;
  /** Each replayed turn's length, newest first, for the next turn's window. */
  historyCharCounts: number[];
  /** What went into the prompt, for the turn's stats. */
  contextStats: TurnStats["context"];
};

/**
 * The turn's plan, or the first rule it breaks. The rules come first, in the
 * order they always have, so a turn breaking several gets the same refusal.
 */
export function planTurn(input: TurnInput, reads: Reads): Plan | Rejected {
  const refused = firstRuleBroken(input, reads);
  if (refused) return refused;

  const newTurn = newTurnText(input, reads);
  if (newTurn instanceof Rejected) return newTurn;

  // The new turn and the instructions go with every turn, so they come out
  // of history's share.
  const reservedChars = newTurn.content.length + reads.instructions.length;
  const admitted = admitHistory(
    historyAsPromptText(reads.historyCandidates, reads.imageUrlById),
    reservedChars,
    reads.newTurnImages.length,
  );
  const turnChars = sum(admitted.map((turn) => turn.contextCharCount));
  const { history, pageCount, pageChars } = withPagesRead(
    admitted,
    MAX_CONTEXT_CHARS - reservedChars - turnChars,
  );

  const prompt = buildPrompt(
    history,
    chat.buildUserTurn(
      newTurn.content,
      reads.newTurnImages.map((image) => image.url),
    ),
  );
  // The request schema already turned away new images for a text-only
  // model; this also covers replayed ones.
  if (countImageInputs(prompt) > 0 && !reads.model?.acceptsImages) {
    return new Rejected(400, {
      message: "Invalid model: must accept image input",
    });
  }
  // Last, as it always has been.
  if (!reads.attachmentsReserved) {
    return new Rejected(404, { message: "Attachment not found" });
  }

  const historyCharCounts = history.map((turn) => turn.contextCharCount);
  return {
    model: reads.model,
    prompt,
    instructions: reads.instructions,
    maxOutputTokens: completionTokenCeiling(
      reads.model,
      input.settings.reasoningEffort,
    ),
    newTurnTranscripts: newTurn.transcripts,
    newTurnCharCount: newTurn.content.length,
    historyCharCounts,
    contextStats: {
      historyReadMessages: reads.historyCandidates.length,
      historyCachedMessages: reads.historyCachedMessages,
      historyMessages: history.length,
      historyChars: sum(historyCharCounts),
      newTurnChars: newTurn.content.length,
      pages: pageCount,
      pageChars,
      maxChars: MAX_CONTEXT_CHARS,
      maxHistoryMessages: MAX_HISTORY_MESSAGES,
    },
  };
}

/* --------------------------------------------------------------- the rules */

/**
 * The first rule that needs only the reads that the turn breaks. Two more
 * come once the prompt is built (the model takes its images, the attachments
 * were reserved), and an edit's own in turn.ts's rewind.
 */
function firstRuleBroken(input: TurnInput, reads: Reads): Rejected | null {
  if (reads.conversation === "missing") {
    return new Rejected(404, { message: "Conversation not found" });
  }
  if (reads.conversation === "changed") {
    return new Rejected(409, {
      message: "Conversation changed or a response is already in progress",
    });
  }

  const { tier, settings } = input;
  if (!reads.modelOffered) {
    return new Rejected(400, {
      message: `Invalid model: ${howToReach(tier) ?? "upgrade"} to use this model`,
    });
  }
  // Thinking is paid for, and only the guest key's credit limit stops guests
  // spending, so they leave it to the model.
  if (settings.reasoningEffort && !CAPABILITIES[tier].chooseEffort) {
    return new Rejected(400, { message: refusalOf(tier, "chooseEffort") });
  }
  // Searches are charged on top of the tokens.
  if (settings.webSearch && !CAPABILITIES[tier].webSearch) {
    return new Rejected(400, { message: refusalOf(tier, "webSearch") });
  }

  const { imageUploadIds } = attachmentIds(input);
  if (reads.newTurnImages.length !== imageUploadIds.length) {
    return new Rejected(404, { message: "Image not found" });
  }
  return null;
}

/** The new turn as the model reads it: its transcripts, then its text. */
function newTurnText(input: TurnInput, reads: Reads) {
  const { audioUploadIds } = attachmentIds(input);
  const transcripts = audioUploadIds.flatMap((audioUploadId) => {
    const content = reads.transcriptByAudioUploadId.get(audioUploadId);
    return content === undefined ? [] : [{ audioUploadId, content }];
  });
  if (transcripts.length !== audioUploadIds.length) {
    return new Rejected(404, { message: "Transcript not found" });
  }

  const content = withTranscripts(
    input.content,
    transcripts.map((transcript) => transcript.content),
  );
  if (content.length >= MAX_CONTEXT_CHARS) {
    return new Rejected(413, {
      message: "Message is too long for one message",
      maxChars: MAX_CONTEXT_CHARS,
      chars: content.length,
    });
  }
  return { content, transcripts };
}

/** A turn's attachments by kind, in the order they were sent. */
export function attachmentIds({ attachments }: Pick<TurnInput, "attachments">) {
  return {
    all: attachments.map((attachment) =>
      attachment.type === "image"
        ? attachment.imageUploadId
        : attachment.audioUploadId,
    ),
    imageUploadIds: attachments.flatMap((attachment) =>
      attachment.type === "image" ? [attachment.imageUploadId] : [],
    ),
    audioUploadIds: attachments.flatMap((attachment) =>
      attachment.type === "transcript" ? [attachment.audioUploadId] : [],
    ),
  };
}

/* -------------------------------------------------------------- the budget */

/**
 * Bounds on what one turn can cost, and which past turns fit inside them. The
 * message cap alone isn't one: 50 turns of the 50k chars the schema allows is
 * a ~2.5M-char prompt, so the character budget is what actually holds the
 * line. Older turns simply fall off.
 */
const MAX_CONTEXT_MESSAGES = 50;

/** The most past turns a prompt replays: the cap, less the new turn. */
export const MAX_HISTORY_MESSAGES = MAX_CONTEXT_MESSAGES - 1;

export const MAX_CONTEXT_CHARS = 100_000;

/** Room for the reply a person reads. */
const MAX_RESPONSE_TOKENS = 4_000;

/**
 * Room for thinking on top of it. Providers count a model's thinking against
 * the same ceiling as its reply, so with no room for it, a model that thinks
 * hard spends the ceiling doing so and writes nothing.
 *
 * About twice what GPT-6 Luna spent on a hard question at each level (1,200 at
 * low, 4,400 at medium, 7,800 at high). The top levels stop at what the 8-minute
 * limit on a call leaves time for.
 */
const THINKING_TOKENS: Record<ReasoningEffort, number> = {
  none: 0,
  minimal: 2_000,
  low: 4_000,
  medium: 8_000,
  high: 16_000,
  xhigh: 32_000,
  max: 32_000,
};

/**
 * The ceiling on one turn's completion, thinking and reply together, within
 * what the model can write. Any unspent thinking room can go to the reply, as
 * providers don't count the two apart. With no effort chosen, it's the model's
 * own default that needs the room, and a model that doesn't say gets plenty.
 */
export function completionTokenCeiling(
  model: Partial<Pick<ChatModel, "maxOutputTokens" | "reasoning">> | undefined,
  chosenEffort: ReasoningEffort | undefined,
) {
  const effort = chosenEffort ?? model?.reasoning?.defaultEffort ?? "high";
  return Math.min(
    MAX_RESPONSE_TOKENS + THINKING_TOKENS[effort],
    model?.maxOutputTokens ?? Number.POSITIVE_INFINITY,
  );
}

/**
 * Images in one prompt, the new turn's included. Attachments outlive the turn
 * they arrived on — a follow-up question about an image the user sent three
 * turns ago has to still see it — but they don't consume the character budget,
 * so this is their own ceiling on what one turn costs. The new turn's images
 * come first; history gets what's left, newest turn first.
 */
const MAX_CONTEXT_IMAGES = 8;

type Budgeted<Image> = {
  /** The turn's length as the prompt carries it, transcripts included. */
  contextCharCount: number;
  images: readonly Image[];
};

/**
 * The past turns that fit alongside a new turn of `newTurnCharCount` and
 * `newTurnImageCount`, newest first: every turn until the next would overrun
 * the character budget, with their images capped newest first.
 */
export function admitHistory<Image, Turn extends Budgeted<Image>>(
  candidatesNewestFirst: readonly Turn[],
  newTurnCharCount: number,
  newTurnImageCount: number,
): Turn[] {
  const admitted: Turn[] = [];
  let remainingChars = MAX_CONTEXT_CHARS - newTurnCharCount;
  let remainingImages = Math.max(0, MAX_CONTEXT_IMAGES - newTurnImageCount);

  for (const turn of candidatesNewestFirst) {
    if (turn.contextCharCount > remainingChars) break;
    remainingChars -= turn.contextCharCount;

    const images = turn.images.slice(0, remainingImages);
    remainingImages -= images.length;
    admitted.push({ ...turn, images });
  }

  return admitted;
}

/**
 * How many of a conversation's newest messages fit the budget, counting from
 * the reply just written. Stored on the conversation, so the next turn reads
 * no more history than this one could use.
 */
export function countMessagesInContextWindow(
  charCountsNewestFirst: readonly number[],
) {
  let charBudget = MAX_CONTEXT_CHARS;
  let messageCount = 0;

  for (const charCount of charCountsNewestFirst) {
    if (messageCount >= MAX_HISTORY_MESSAGES) break;
    if (charBudget - charCount < 0) break;
    charBudget -= charCount;
    messageCount += 1;
  }

  return messageCount;
}

/** Less of a page than this says too little to be worth sending. */
const MIN_PAGE_CHARS = 2_000;

/** Marks a page the prompt had room for only the start of. */
export const PAGE_CUT_SHORT = "\n[The rest of this page didn't fit.]";

/**
 * Of the pages read for past replies, newest reply first, what fits in
 * `roomChars` as `blockChars` measures them: whole pages while they fit, then
 * as much of the next as there's room for, if that's worth sending. The turns
 * themselves come first, so pages only get what they left.
 */
export function admitPages<Page extends { content: string }>(
  pagesNewestFirst: readonly (readonly Page[])[],
  roomChars: number,
  blockChars: (pages: readonly Page[]) => number,
): Page[][] {
  let remainingChars = roomChars;

  return pagesNewestFirst.map((pages) => {
    const admitted: Page[] = [];
    for (const page of pages) {
      const addedChars = blockChars([...admitted, page]) - blockChars(admitted);
      if (addedChars <= remainingChars) {
        admitted.push(page);
        remainingChars -= addedChars;
        continue;
      }
      const wrapperChars = addedChars - page.content.length;
      const fits = remainingChars - wrapperChars - PAGE_CUT_SHORT.length;
      if (fits >= MIN_PAGE_CHARS) {
        admitted.push({
          ...page,
          content: page.content.slice(0, fits) + PAGE_CUT_SHORT,
        });
        remainingChars = 0;
      }
    }
    return admitted;
  });
}

/* ------------------------------------------------- turns as the model reads */

/** A past turn as the prompt carries it, newest first. */
type PromptTurn = {
  role: chat.ChatTurn["role"];
  promptContent: string;
  contextCharCount: number;
  pages: data.messages.HistoryPage[];
  /** Its images' links, which the image cap can cut. */
  images: string[];
};

/** History candidates as the prompt would carry them, measured for the budget. */
function historyAsPromptText(
  candidates: readonly data.messages.HistoryCandidate[],
  imageUrlById: ReadonlyMap<string, string>,
): PromptTurn[] {
  return candidates.map((candidate) => {
    const promptContent = withTranscripts(
      candidate.content,
      candidate.transcripts.map((transcript) => transcript.content),
    );
    return {
      role: candidate.role,
      promptContent,
      contextCharCount: promptContent.length,
      pages: candidate.pages,
      images: candidate.images.flatMap((image) => {
        const url = imageUrlById.get(image.imageUploadId);
        return url ? [url] : [];
      }),
    };
  });
}

/**
 * The history with the pages past replies read put back, on the message each
 * answered, in what the turns left of the budget. They don't count towards
 * the window the next turn reads: they're what's dropped first.
 */
function withPagesRead(historyNewestFirst: PromptTurn[], roomChars: number) {
  const pagesNewestFirst = historyNewestFirst.map((turn, index) =>
    turn.role === "assistant" && historyNewestFirst[index + 1]?.role === "user"
      ? turn.pages
      : [],
  );
  const admitted = admitPages(
    pagesNewestFirst,
    roomChars,
    (pages) => pagesReadBlock(pages).length,
  );

  let pageCount = 0;
  let pageChars = 0;
  const history = historyNewestFirst.map((turn, index) => {
    const pages = admitted[index - 1] ?? [];
    if (turn.role !== "user" || pages.length === 0) return turn;
    const block = pagesReadBlock(pages);
    pageCount += pages.length;
    pageChars += block.length;
    return { ...turn, promptContent: turn.promptContent + block };
  });
  return { history, pageCount, pageChars };
}

const TRANSCRIPT_SEPARATOR = "\n\n";

/** A turn's text as the model reads it: its transcripts first, in link order. */
function withTranscripts(content: string, transcripts: readonly string[]) {
  if (transcripts.length === 0) return content;
  return `${transcripts.join(TRANSCRIPT_SEPARATOR)}${TRANSCRIPT_SEPARATOR}${content}`;
}

/**
 * What a past message carries of the pages the model read to answer it:
 * nothing when it read none.
 */
function pagesReadBlock(pages: readonly data.messages.HistoryPage[]) {
  if (pages.length === 0) return "";
  const read = pages.map(
    (page) =>
      `<page url="${attribute(page.url)}" title="${attribute(page.title)}">\n${page.content}\n</page>`,
  );
  return `\n\n<pages_read>\nYou opened these pages while answering this message, and they're kept here so you needn't open them again. Open one again only if it may have changed or the person asks you to.\n${read.join("\n")}\n</pages_read>`;
}

function attribute(value: string) {
  return value.replace(/"/g, "'").replace(/\s+/g, " ");
}

/**
 * The whole prompt, oldest turn first, ending on the new one. Images only
 * ever ride on user turns, so a turn without them keeps whichever role it
 * had.
 */
function buildPrompt(
  historyNewestFirst: readonly PromptTurn[],
  newTurn: chat.ChatTurn,
): chat.ChatTurn[] {
  return [
    ...historyNewestFirst
      .map((turn): chat.ChatTurn =>
        turn.images.length > 0
          ? chat.buildUserTurn(turn.promptContent, turn.images)
          : { role: turn.role, content: turn.promptContent },
      )
      .reverse(),
    newTurn,
  ];
}

export function countImageInputs(turns: readonly chat.ChatTurn[]) {
  return turns.reduce(
    (count, turn) =>
      Array.isArray(turn.content)
        ? count +
          turn.content.filter((content) => content.type === "input_image")
            .length
        : count,
    0,
  );
}

function sum(numbers: readonly number[]) {
  return numbers.reduce((total, n) => total + n, 0);
}
