/**
 * A chat turn, start to finish: what POST and PATCH .../messages run.
 * Imported as `turns`: `turns.run()`.
 *
 * run() at the top is the whole story. Below it, in the order it uses them,
 * is everything that happens before the response goes back: the request, the
 * claim, the reads, the checks and the prompt. Everything after (asking the
 * model, saving, the stream's events) is in reply.ts.
 *
 * A turn can also start with no request: when a tool the model left working
 * in the background is done, resumeCalls() answers its result (at the end).
 */

import type { Context } from "hono";
import type { z } from "zod";
import { randomUUID } from "node:crypto";
import type {
  ChatModel,
  MessageAttachmentInput,
  ReasoningEffort,
  TurnStats,
} from "@parley/contract";
import { CAPABILITIES, howToReach, type Tier } from "@parley/contract/tiers";
import { logger } from "@parley/server-kit/runtime/logger";
import * as data from "../data";
import { chat } from "../ai";
import * as memory from "../memory";
import * as agentTools from "../agentTools";
import {
  measureStep,
  withTurnMetrics,
  type TurnMetrics,
} from "../metrics/turnMetrics";
import { refusalOf } from "../middleware/auth.middleware";
import type { messageCreateBodySchema } from "../schema/messages.schema";
import * as uploads from "../uploads/uploads";
import {
  MAX_CONTEXT_CHARS,
  MAX_HISTORY_MESSAGES,
  admitHistory,
  admitPages,
} from "./contextWindow";
import {
  buildPrompt,
  countImageInputs,
  pagesReadBlock,
  withTranscripts,
} from "./prompt";
import { openReply, writeReply } from "./reply";

const log = logger.child({ component: "chat-turn" });

/**
 * Answers a user turn, as server-sent events (see reply.ts). An edit names
 * the message it's `replacing`: that message and everything after it go,
 * and the new turn takes their place.
 *
 * A turn that can't run gets a plain JSON error instead, and destroys
 * nothing: everything is checked before an edit's old messages are dropped.
 */
export function run(
  c: Context,
  request: TurnRequest,
  { replacing }: { replacing?: string } = {},
) {
  return withTurnMetrics(request.conversationId, async (metrics) => {
    const started = await startTurn(request, metrics, replacing);
    if (started instanceof TurnRejected) {
      return c.json(started.body, started.status);
    }
    return started.reply.respond(c);
  });
}

/**
 * Claims, reads, checks and prepares the turn, then starts the reply: the
 * reply and how its writing ends, or why the turn can't run.
 */
async function startTurn(
  request: TurnRequest,
  metrics: TurnMetrics,
  replacing?: string,
) {
  // The conversation, so no other turn answers it at the same time, and
  // the attachments, so none is deleted while the turn reads them.
  const claim = claimTurn(request);

  let prepared: PreparedTurn;
  try {
    prepared = await prepareTurn(request, claim, replacing);
    if (replacing !== undefined) {
      await measureStep("rewindTo", undefined, () =>
        rewindTo(request, claim, replacing),
      );
    }
  } catch (error) {
    // Released before answering, so a client that retries at once doesn't
    // meet its own claim.
    await claim.release();
    if (error instanceof TurnRejected) return error;
    throw error;
  }

  const reply = openReply(request, metrics);
  // Not awaited by run(): the response goes back now, and the reply is
  // written and saved whether or not the client stays to read it. GET
  // .../messages is the source of truth.
  const written = writeReply(request, claim, prepared, reply).catch(
    (error: unknown) => {
      logger.error("Writing a reply failed", error);
      return "failed" as const;
    },
  );
  return { reply, written };
}

/* ------------------------------------------------------------- the request */

/** One user turn to answer, as the request asked for it. */
export type TurnRequest = {
  userId: string;
  /** Whose turn it is: what it may ask for, and the key it's billed to. */
  tier: Tier;
  conversationId: string;
  content: string;
  chosenModelId: string;
  /** How hard the model thinks; left to the model when undefined. */
  reasoningEffort: ReasoningEffort | undefined;
  /** Whether the model may search the web and open pages. */
  webSearch: boolean;
  /** Every attachment, images and transcripts, in the order they were sent. */
  attachmentIds: string[];
  imageUploadIds: string[];
  audioUploadIds: string[];
  /** The conversation's head as the client last saw it. */
  expectedLastMessageId: string | null;
  /**
   * Set when the message isn't the user's but a background tool's result
   * (resumeCalls): the tool, and the call it answers.
   */
  toolResult?: { toolName: string; asyncToolCallId: string };
};

/** The turn a validated POST or PATCH .../messages asks for. */
export function requestFrom(
  { userId, tier }: { userId: string; tier: Tier },
  conversationId: string,
  {
    messageContent,
    chosenModelId,
    reasoningEffort,
    webSearch,
    attachments,
    lastMessageId,
  }: z.output<typeof messageCreateBodySchema>,
): TurnRequest {
  return {
    userId,
    tier,
    conversationId,
    content: messageContent,
    chosenModelId,
    reasoningEffort,
    webSearch: webSearch ?? false,
    ...attachmentFields(attachments),
    expectedLastMessageId: lastMessageId,
  };
}

/** A turn's attachments, as the claim and the reads take them. */
function attachmentFields(attachments: readonly MessageAttachmentInput[]) {
  return {
    attachmentIds: attachments.map((attachment) =>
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

/** A turn that can't run, with the answer the request gets instead. */
class TurnRejected extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 413,
    readonly body: { message: string; maxChars?: number; chars?: number },
  ) {
    super(body.message);
  }
}

/* --------------------------------------------------------------- the claim */

/**
 * What one turn holds while it runs: the conversation, so no other turn
 * answers it at the same time, and its attachments, so none is deleted out
 * from under it. Both are taken under one token.
 */
export type TurnClaim = {
  token: string;
  /** Groups the claim's timings with the reads readTurn runs beside it. */
  readBatchId: string;
  /** False when the conversation moved on or another turn holds it. */
  conversationClaimedPromise: Promise<boolean>;
  /** False when an attachment is missing or not the user's. */
  attachmentsReservedPromise: Promise<boolean>;
  /**
   * Lets go of both, for a turn that won't be saved. A saved turn lets go in
   * the transaction that saves it, so it never calls this. Never throws.
   */
  release(): Promise<void>;
};

/**
 * Starts taking the claim and the reservations. Neither is awaited here, so
 * the caller can read everything else the turn needs alongside them.
 */
function claimTurn(request: {
  userId: string;
  conversationId: string;
  expectedLastMessageId: string | null;
  attachmentIds: readonly string[];
}): TurnClaim {
  const token = randomUUID();
  const readBatchId = randomUUID();
  const conversationClaimedPromise = measureStep(
    "claimConversationTurn",
    readBatchId,
    () =>
      data.conversations.claimConversationTurn(
        request.userId,
        request.conversationId,
        request.expectedLastMessageId,
        token,
      ),
  ).then((claimToken) => claimToken !== null);
  const attachmentsReservedPromise = measureStep(
    "claimAttachments",
    readBatchId,
    () =>
      data.attachments.claimAttachments(
        request.userId,
        request.attachmentIds,
        token,
      ),
  );

  async function release() {
    // A failed read elsewhere doesn't cancel the claim; let it land before
    // undoing it, or the undo could run first and leave it held.
    await Promise.allSettled([
      conversationClaimedPromise,
      attachmentsReservedPromise,
    ]);
    await data.attachments.unclaimAttachments(token).catch((error) => {
      log.error("Failed to release attachment reservations", error, {
        conversationId: request.conversationId,
      });
    });
    await data.conversations
      .unclaimConversationTurn(request.userId, request.conversationId, token)
      .catch((error) => {
        log.error("Failed to release conversation turn claim", error, {
          conversationId: request.conversationId,
        });
      });
  }

  return {
    token,
    readBatchId,
    conversationClaimedPromise,
    attachmentsReservedPromise,
    release,
  };
}

/* ------------------------------------ the reads, the checks and the prompt */

export type PreparedTurn = {
  /** The chosen model, as the catalog describes it. */
  model: ChatModel | undefined;
  /** The prompt, oldest turn first. */
  prompt: chat.ChatTurn[];
  /** Each replayed turn's length, newest first, for the next turn's window. */
  historyCharCounts: number[];
  newTurnCharCount: number;
  /** The new turn's transcripts, kept with its text once it's saved. */
  newTurnTranscripts: data.messages.HistoryTranscript[];
  /** The conversation's project's instructions; "" for a chat in no project. */
  instructions: string;
  /** What went into the prompt, for the turn's stats. */
  contextStats: TurnStats["context"];
};

/**
 * Reads, checks and builds the turn. Throws TurnRejected for anything that
 * stops it. `beforeMessageId` takes the history from before a message instead
 * of from the tail: an edit replaces that message and everything after it, so
 * none of it is context.
 */
async function prepareTurn(
  request: TurnRequest,
  claim: TurnClaim,
  beforeMessageId?: string,
): Promise<PreparedTurn> {
  const reads = await readTurn(request, claim, beforeMessageId);
  const newTurn = checkTurn(request, reads);

  // The new turn and the instructions go with every turn, so they come out of
  // history's share.
  const { history, pageCount, pageChars } = await historyForPrompt(
    request.userId,
    reads.historyCandidates,
    {
      reservedChars: newTurn.content.length + reads.instructions.length,
      newTurnImageCount: reads.newTurnImages.length,
    },
  );
  const prompt = buildPrompt(
    history,
    chat.buildUserTurn(
      newTurn.content,
      reads.newTurnImages.map((image) => image.url),
    ),
  );
  // The request schema already turned away new images for a text-only
  // model, before anything was claimed; this also covers replayed ones.
  if (countImageInputs(prompt) > 0 && !reads.model?.acceptsImages) {
    throw new TurnRejected(400, {
      message: "Invalid model: must accept image input",
    });
  }
  // Last, as it always has been: a turn that breaks several rules gets the
  // same refusal it always did.
  if (!reads.attachmentsReserved) {
    throw new TurnRejected(404, { message: "Attachment not found" });
  }

  const historyCharCounts = history.map((turn) => turn.contextCharCount);
  return {
    model: reads.model,
    prompt,
    historyCharCounts,
    newTurnCharCount: newTurn.content.length,
    newTurnTranscripts: newTurn.transcripts,
    instructions: reads.instructions,
    contextStats: {
      historyReadMessages: reads.historyCandidates.length,
      historyCachedMessages: reads.historyCachedMessages,
      historyMessages: history.length,
      historyChars: historyCharCounts.reduce((total, n) => total + n, 0),
      newTurnChars: newTurn.content.length,
      pages: pageCount,
      pageChars,
      maxChars: MAX_CONTEXT_CHARS,
      maxHistoryMessages: MAX_HISTORY_MESSAGES,
    },
  };
}

type TurnReads = Awaited<ReturnType<typeof readTurn>>;

/**
 * Everything the turn reads, in one batch beside the claim it waits on: the
 * slowest of them is what the turn waits for.
 */
async function readTurn(
  request: TurnRequest,
  claim: TurnClaim,
  beforeMessageId: string | undefined,
) {
  const { userId, conversationId } = request;
  const knownText = memory.historyText.known(userId, conversationId);
  const measured = <T>(operation: string, run: () => PromiseLike<T>) =>
    measureStep(operation, claim.readBatchId, run);

  const [
    conversation,
    attachmentsReserved,
    modelOffered,
    model,
    newTurnImages,
    transcriptByAudioUploadId,
    historyCandidates,
    instructions,
  ] = await Promise.all([
    conversationState(request, claim),
    claim.attachmentsReservedPromise,
    measured("offersModelTo", () =>
      chat.offersModelTo(request.tier, request.chosenModelId),
    ),
    measured("findModel", () => chat.findModel(request.chosenModelId)),
    measured("resolveImages", () =>
      data.images.resolveImages(userId, request.imageUploadIds),
    ),
    measured("findTranscripts", () =>
      data.transcripts.findTranscripts(userId, request.audioUploadIds),
    ),
    measured("findContextHistory", () =>
      data.messages.findContextHistory({
        userId,
        conversationId,
        maximumMessageCount: MAX_HISTORY_MESSAGES,
        ...(beforeMessageId === undefined ? {} : { beforeMessageId }),
        ...(knownText === undefined ? {} : { knownText }),
      }),
    ),
    measured("findInstructions", () =>
      data.projects.findConversationInstructions(userId, conversationId),
    ),
  ]);
  memory.historyText.rememberHistory(userId, conversationId, historyCandidates);

  return {
    conversation,
    attachmentsReserved,
    modelOffered,
    model,
    newTurnImages,
    transcriptByAudioUploadId,
    historyCandidates,
    historyCachedMessages: historyCandidates.filter((candidate) =>
      knownText?.messages.has(candidate.id),
    ).length,
    instructions,
  };
}

/**
 * Whether this turn holds the conversation. When it doesn't, whether that's
 * because it moved on (or another turn holds it) or isn't the user's at all:
 * it waits for the claim, then makes one more read to tell those apart.
 */
async function conversationState(
  request: TurnRequest,
  claim: TurnClaim,
): Promise<"claimed" | "changed" | "missing"> {
  if (await claim.conversationClaimedPromise) return "claimed";
  const owned = await data.conversations.findOwnedConversation(
    request.userId,
    request.conversationId,
  );
  return owned ? "changed" : "missing";
}

/**
 * Every rule that needs only the reads: throws TurnRejected for the first it
 * breaks. Returns the new turn as the model reads it. Two checks come later:
 * whether the model takes the prompt's images, and the attachments'
 * reservation, both in prepareTurn. An edit's own are in rewindTo.
 */
function checkTurn(request: TurnRequest, reads: TurnReads) {
  if (reads.conversation === "missing") {
    throw new TurnRejected(404, { message: "Conversation not found" });
  }
  if (reads.conversation === "changed") {
    throw new TurnRejected(409, {
      message: "Conversation changed or a response is already in progress",
    });
  }

  const capabilities = CAPABILITIES[request.tier];
  if (!reads.modelOffered) {
    throw new TurnRejected(400, {
      message: `Invalid model: ${howToReach(request.tier) ?? "upgrade"} to use this model`,
    });
  }
  // Thinking is paid for, and only the guest key's credit limit stops guests
  // spending, so they leave it to the model.
  if (request.reasoningEffort && !capabilities.chooseEffort) {
    throw new TurnRejected(400, {
      message: refusalOf(request.tier, "chooseEffort"),
    });
  }
  // Searches are charged on top of the tokens.
  if (request.webSearch && !capabilities.webSearch) {
    throw new TurnRejected(400, {
      message: refusalOf(request.tier, "webSearch"),
    });
  }

  if (reads.newTurnImages.length !== request.imageUploadIds.length) {
    throw new TurnRejected(404, { message: "Image not found" });
  }
  const transcripts = request.audioUploadIds.flatMap((audioUploadId) => {
    const content = reads.transcriptByAudioUploadId.get(audioUploadId);
    return content === undefined ? [] : [{ audioUploadId, content }];
  });
  if (transcripts.length !== request.audioUploadIds.length) {
    throw new TurnRejected(404, { message: "Transcript not found" });
  }
  const content = withTranscripts(
    request.content,
    transcripts.map((transcript) => transcript.content),
  );
  if (content.length >= MAX_CONTEXT_CHARS) {
    throw new TurnRejected(413, {
      message: "Message is too long for one message",
      maxChars: MAX_CONTEXT_CHARS,
      chars: content.length,
    });
  }
  return { content, transcripts };
}

/** A past turn as the prompt carries it, newest first. */
type AdmittedTurn = {
  role: chat.ChatTurn["role"];
  promptContent: string;
  contextCharCount: number;
  pages: data.messages.HistoryPage[];
  imageUrls: string[];
};

/**
 * The past turns that go in the prompt, newest first: as many as fit beside
 * what every turn sends (`reservedChars`: the new turn and the instructions),
 * with their images signed, then the pages past replies read, in whatever
 * room the turns leave.
 */
async function historyForPrompt(
  userId: string,
  candidates: readonly data.messages.HistoryCandidate[],
  {
    reservedChars,
    newTurnImageCount,
  }: { reservedChars: number; newTurnImageCount: number },
) {
  const admitted = await admitAndSignHistory(
    userId,
    candidates,
    reservedChars,
    newTurnImageCount,
  );
  const turnChars = admitted.reduce(
    (total, turn) => total + turn.contextCharCount,
    0,
  );
  return withPagesRead(admitted, MAX_CONTEXT_CHARS - reservedChars - turnChars);
}

/** History candidates as the prompt would carry them, measured for the budget. */
function measureHistory(candidates: readonly data.messages.HistoryCandidate[]) {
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
      images: candidate.images,
    };
  });
}

/** Admits the history that fits, then signs only the images it kept. */
async function admitAndSignHistory(
  userId: string,
  candidates: readonly data.messages.HistoryCandidate[],
  reservedChars: number,
  newTurnImageCount: number,
): Promise<AdmittedTurn[]> {
  const admitted = admitHistory(
    measureHistory(candidates),
    reservedChars,
    newTurnImageCount,
  );
  const urlByImageUploadId = await data.images.resolveImageAttachmentUrls(
    userId,
    admitted.flatMap((turn) => turn.images),
  );

  return admitted.map(({ images, ...turn }) => ({
    ...turn,
    imageUrls: images.flatMap((image) => {
      const url = urlByImageUploadId.get(image.imageUploadId);
      return url ? [url] : [];
    }),
  }));
}

/**
 * The history with the pages past replies read put back, on the message each
 * answered, in what the turns left of the budget. They don't count towards
 * the window the next turn reads: they're what's dropped first.
 */
function withPagesRead(historyNewestFirst: AdmittedTurn[], roomChars: number) {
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

/* ----------------------------------------------------------------- an edit */

/**
 * Drops a message and everything after it, under the claim this turn already
 * holds, and releases the images that lose their last link: what an edit does
 * before its new turn is answered. Only a user message can be replaced; the
 * check happens before anything is deleted.
 */
async function rewindTo(
  request: TurnRequest,
  claim: TurnClaim,
  messageId: string,
) {
  const rewound = await data.messages.deleteOwnedMessage(
    request.userId,
    request.conversationId,
    messageId,
    { claimToken: claim.token, onlyRole: "user" },
  );

  if (!rewound) {
    throw new TurnRejected(404, { message: "Message not found" });
  }
  if (rewound.status === "wrong_role") {
    throw new TurnRejected(400, {
      message: "Only user messages can be edited",
    });
  }
  if (rewound.status === "active") {
    throw new TurnRejected(409, {
      message: "A response is already in progress",
    });
  }

  await uploads.deleteObjects(
    request.userId,
    rewound.imageUploadIds.map((uploadId) => ({
      kind: "image" as const,
      uploadId,
    })),
  );
}

/* ------------------------------------------------ a background tool's result */

/**
 * How many times a result tries for the chat when it moved on in between,
 * as when the user sends a message the moment the result is due.
 */
const RESUME_CLAIM_TRIES = 3;

/**
 * Asks the model again for each call, with what came of the work it left
 * going, as a new message in the chat: what agentTools/asyncWork.ts ends in.
 * A call that can't be answered now (the chat is busy, or the model failed)
 * is handed back for the sweep to try again.
 */
export async function resumeCalls(asyncToolCallIds: readonly string[]) {
  for (const id of asyncToolCallIds) {
    await resumeCall(id).catch((error: unknown) =>
      log.error("Answering a background tool's result failed", error, {
        asyncToolCallId: id,
      }),
    );
  }
}

async function resumeCall(asyncToolCallId: string) {
  // Only one instance gets the call, however many heard it was ready.
  const call = await data.asyncToolCalls.claimForResume(asyncToolCallId);
  if (!call) return;

  let outcome: "saved" | "cancelled" | "failed" | "busy" = "busy";
  try {
    const result = await agentTools.resultOf(call);
    for (let tries = 0; tries < RESUME_CLAIM_TRIES; tries++) {
      // The head the result goes after: whatever the chat is at now.
      const conversation = await data.conversations.findOwnedConversation(
        call.userId,
        call.conversationId,
      );
      // A deleted chat took the call with it.
      if (!conversation) return;

      const request: TurnRequest = {
        userId: call.userId,
        tier: call.tier,
        conversationId: call.conversationId,
        content: `[From Parley, not the user: ${call.toolName} has finished.] ${result.text}`,
        chosenModelId: call.chosenModelId,
        reasoningEffort: call.reasoningEffort ?? undefined,
        webSearch: call.webSearch,
        ...attachmentFields(result.attachments),
        expectedLastMessageId: conversation.lastMessageId,
        toolResult: { toolName: call.toolName, asyncToolCallId: call.id },
      };
      const started = await withTurnMetrics(call.conversationId, (metrics) =>
        startTurn(request, metrics),
      );
      if (!(started instanceof TurnRejected)) {
        outcome = await started.written;
        return;
      }
      // Anything but the chat being busy won't change by trying again now.
      if (started.status !== 409) {
        log.warn("A background tool's result was turned away", {
          asyncToolCallId: call.id,
          status: started.status,
          message: started.body.message,
        });
        outcome = "failed";
        return;
      }
    }
  } finally {
    // Saved marks the call resumed in the same transaction. A busy chat
    // isn't the call's fault, so it doesn't count towards giving up.
    if (outcome !== "saved") {
      await data.asyncToolCalls.releaseResume(call.id, {
        attempted: outcome !== "busy",
      });
    }
  }
}
