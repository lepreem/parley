/**
 * A chat turn, start to finish. Imported as `turns`.
 *
 * A turn starts three ways: a message (POST .../messages), an edit (PATCH
 * .../messages/:id) or a background tool's result (resumeCalls, at the end).
 * Each becomes a TurnInput, and every one goes the same way, in startTurn:
 *
 *   claim → read → plan (plan.ts) → rewind, for an edit → reply (reply.ts)
 *
 * Everything up to the reply happens before the response goes back; a turn
 * that can't run is turned away there and destroys nothing. The reply is
 * written and saved after.
 */

import type { Context } from "hono";
import type { z } from "zod";
import { randomUUID } from "node:crypto";
import type { MessageAttachmentInput, ReasoningEffort } from "@parley/contract";
import type { Tier } from "@parley/contract/tiers";
import { logger } from "@parley/server-kit/runtime/logger";
import * as data from "../data";
import { chat } from "../ai";
import * as agentTools from "../agentTools";
import * as memory from "../memory";
import {
  measureStep,
  withTurnMetrics,
  type TurnMetrics,
} from "../metrics/turnMetrics";
import type { messageCreateBodySchema } from "../schema/messages.schema";
import * as uploads from "../uploads/uploads";
import {
  MAX_HISTORY_MESSAGES,
  Rejected,
  attachmentIds,
  planTurn,
  type Plan,
  type Reads,
} from "./plan";
import { openReply, writeReply } from "./reply";

const log = logger.child({ component: "chat-turn" });

/**
 * Answers a message or an edit as the response to its request: server-sent
 * events (see reply.ts), or a plain JSON error for a turn that can't run.
 */
export function run(c: Context, input: TurnInput) {
  return withTurnMetrics(input.conversationId, async (metrics) => {
    const started = await startTurn(input, metrics);
    if (started instanceof Rejected) {
      return c.json(started.body, started.status);
    }
    return started.reply.respond(c);
  });
}

/**
 * Claims, reads, plans and, for an edit, rewinds; then starts the reply.
 * Returns the reply and how its writing ends, or why the turn can't run.
 */
async function startTurn(input: TurnInput, metrics: TurnMetrics) {
  // The conversation, so no other turn answers it at the same time, and the
  // attachments, so none is deleted while the turn reads them.
  const lock = claim(input);

  let plan: Plan | Rejected;
  try {
    plan = planTurn(input, await read(input, lock));
    if (!(plan instanceof Rejected) && input.kind === "edit") {
      plan = (await rewind(input, lock)) ?? plan;
    }
  } catch (error) {
    await lock.release();
    throw error;
  }
  if (plan instanceof Rejected) {
    // Released before answering, so a client that retries at once doesn't
    // meet its own claim.
    await lock.release();
    return plan;
  }

  const reply = openReply(input, metrics);
  // Not awaited by run(): the response goes back now, and the reply is
  // written and saved whether or not the client stays to read it. GET
  // .../messages is the source of truth.
  const written = writeReply(input, plan, lock, reply).catch(
    (error: unknown) => {
      log.error("Writing a reply failed", error);
      return "failed" as const;
    },
  );
  return { reply, written };
}

/* --------------------------------------------------------------- the input */

type TurnBase = {
  userId: string;
  /** Whose turn it is: what it may ask for, and the key it's billed to. */
  tier: Tier;
  conversationId: string;
  /** The message, as the user wrote it or as Parley wrote a tool's result. */
  content: string;
  /** Images and transcripts, in the order they were sent. */
  attachments: MessageAttachmentInput[];
  settings: {
    chosenModelId: string;
    /** How hard the model thinks; left to the model when undefined. */
    reasoningEffort: ReasoningEffort | undefined;
    /** Whether the model may search the web and open pages. */
    webSearch: boolean;
  };
  /** The conversation's last message as the turn found it; null for a new chat. */
  head: string | null;
};

/** One turn to answer, however it started. */
export type TurnInput =
  | (TurnBase & { kind: "message" })
  /** Replaces a message and everything after it. */
  | (TurnBase & { kind: "edit"; replacing: string })
  /** A background tool's result, which the message carries. */
  | (TurnBase & {
      kind: "toolResult";
      answers: { toolName: string; asyncToolCallId: string };
    });

type SendBody = z.output<typeof messageCreateBodySchema>;
type Sender = { userId: string; tier: Tier };

/** The turn a validated POST .../messages asks for. */
export function messageInput(
  sender: Sender,
  conversationId: string,
  body: SendBody,
): TurnInput {
  return { kind: "message", ...baseFrom(sender, conversationId, body) };
}

/** The turn a validated PATCH .../messages/:messageId asks for. */
export function editInput(
  sender: Sender,
  { conversationId, messageId }: { conversationId: string; messageId: string },
  body: SendBody,
): TurnInput {
  return {
    kind: "edit",
    replacing: messageId,
    ...baseFrom(sender, conversationId, body),
  };
}

function baseFrom(
  { userId, tier }: Sender,
  conversationId: string,
  body: SendBody,
): TurnBase {
  return {
    userId,
    tier,
    conversationId,
    content: body.messageContent,
    attachments: body.attachments,
    settings: {
      chosenModelId: body.chosenModelId,
      reasoningEffort: body.reasoningEffort,
      webSearch: body.webSearch ?? false,
    },
    head: body.lastMessageId,
  };
}

/* --------------------------------------------------------------- the claim */

/**
 * What one turn holds while it runs: the conversation, so no other turn
 * answers it at the same time, and its attachments, so none is deleted out
 * from under it. Both are taken under one token.
 */
export type TurnClaim = {
  token: string;
  /** Groups the claim's timings with the reads read() runs beside it. */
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
 * read() can read everything else the turn needs alongside them.
 */
function claim(input: TurnInput): TurnClaim {
  const token = randomUUID();
  const readBatchId = randomUUID();
  const conversationClaimedPromise = measureStep(
    "claimConversationTurn",
    readBatchId,
    () =>
      data.conversations.claimConversationTurn(
        input.userId,
        input.conversationId,
        input.head,
        token,
      ),
  ).then((claimToken) => claimToken !== null);
  const attachmentsReservedPromise = measureStep(
    "claimAttachments",
    readBatchId,
    () =>
      data.attachments.claimAttachments(
        input.userId,
        attachmentIds(input).all,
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
        conversationId: input.conversationId,
      });
    });
    await data.conversations
      .unclaimConversationTurn(input.userId, input.conversationId, token)
      .catch((error) => {
        log.error("Failed to release conversation turn claim", error, {
          conversationId: input.conversationId,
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

/* --------------------------------------------------------------- the reads */

/**
 * Everything the turn reads, in one batch beside the claim it waits on: the
 * slowest of them is what the turn waits for. An edit reads the history from
 * before the message it replaces, since none of what follows is context.
 */
async function read(input: TurnInput, lock: TurnClaim): Promise<Reads> {
  const { userId, conversationId, settings } = input;
  const { imageUploadIds, audioUploadIds } = attachmentIds(input);
  const knownText = memory.historyText.known(userId, conversationId);
  const measured = <T>(operation: string, run: () => PromiseLike<T>) =>
    measureStep(operation, lock.readBatchId, run);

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
    conversationState(input, lock),
    lock.attachmentsReservedPromise,
    measured("offersModelTo", () =>
      chat.offersModelTo(input.tier, settings.chosenModelId),
    ),
    measured("findModel", () => chat.findModel(settings.chosenModelId)),
    measured("resolveImages", () =>
      data.images.resolveImages(userId, imageUploadIds),
    ),
    measured("findTranscripts", () =>
      data.transcripts.findTranscripts(userId, audioUploadIds),
    ),
    measured("findContextHistory", () =>
      data.messages.findContextHistory({
        userId,
        conversationId,
        maximumMessageCount: MAX_HISTORY_MESSAGES,
        ...(input.kind === "edit" ? { beforeMessageId: input.replacing } : {}),
        ...(knownText === undefined ? {} : { knownText }),
      }),
    ),
    measured("findInstructions", () =>
      data.projects.findConversationInstructions(userId, conversationId),
    ),
  ]);
  memory.historyText.rememberHistory(userId, conversationId, historyCandidates);

  // The history read is already held to the turns that fit last time, so
  // this signs little the plan won't use.
  const imageUrlById = await data.images.resolveImageAttachmentUrls(
    userId,
    historyCandidates.flatMap((candidate) => candidate.images),
  );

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
    imageUrlById,
    instructions,
  };
}

/**
 * Whether this turn holds the conversation. When it doesn't, whether that's
 * because it moved on (or another turn holds it) or isn't the user's at all:
 * it waits for the claim, then makes one more read to tell those apart.
 */
async function conversationState(
  input: TurnInput,
  lock: TurnClaim,
): Promise<Reads["conversation"]> {
  if (await lock.conversationClaimedPromise) return "claimed";
  const owned = await data.conversations.findOwnedConversation(
    input.userId,
    input.conversationId,
  );
  return owned ? "changed" : "missing";
}

/* ----------------------------------------------------------------- an edit */

/**
 * Drops the message an edit replaces and everything after it, under the
 * claim the turn already holds, and releases the images that lose their last
 * link. Only a user message can be replaced; that's checked before anything
 * is deleted. Undefined when it's done, or why it couldn't be.
 */
async function rewind(
  input: TurnInput & { kind: "edit" },
  lock: TurnClaim,
): Promise<Rejected | undefined> {
  const rewound = await measureStep("rewindTo", undefined, () =>
    data.messages.deleteOwnedMessage(
      input.userId,
      input.conversationId,
      input.replacing,
      { claimToken: lock.token },
    ),
  );

  if (!rewound) return new Rejected(404, { message: "Message not found" });
  if (rewound.status === "wrong_role") {
    return new Rejected(400, { message: "Only user messages can be edited" });
  }
  if (rewound.status === "active") {
    return new Rejected(409, { message: "A response is already in progress" });
  }

  await uploads.deleteObjects(
    input.userId,
    rewound.imageUploadIds.map((uploadId) => ({
      kind: "image" as const,
      uploadId,
    })),
  );
  return undefined;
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
 * is handed back for the sweep to try again. Shutdown waits for the one
 * being answered and leaves the rest for another process.
 */
export async function resumeCalls(asyncToolCallIds: readonly string[]) {
  for (const id of asyncToolCallIds) {
    await memory.resumedCalls
      .answer(() => resumeCall(id))
      .catch((error: unknown) =>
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

      const input: TurnInput = {
        kind: "toolResult",
        answers: { toolName: call.toolName, asyncToolCallId: call.id },
        userId: call.userId,
        tier: call.tier,
        conversationId: call.conversationId,
        content: `[From Parley, not the user: ${call.toolName} has finished.] ${result.text}`,
        attachments: result.attachments,
        settings: {
          chosenModelId: call.chosenModelId,
          reasoningEffort: call.reasoningEffort ?? undefined,
          webSearch: call.webSearch,
        },
        head: conversation.lastMessageId,
      };
      const started = await withTurnMetrics(call.conversationId, (metrics) =>
        startTurn(input, metrics),
      );
      if (!(started instanceof Rejected)) {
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
