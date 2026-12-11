// TODO: stop referring to ONLY images as attachments. attachments means both in one var, seperated by "kind" attr.
// TODO: refactor and fix patching&deletion handlers.

import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import type {
  ChatMessage,
  MessageSource,
  MessagesResponse,
  PermissionMode,
  ReasoningEffort,
  ReplyStreamEvents,
} from "@parley/contract";
import { addSource } from "@parley/server-kit/webSources";
import { SSEEventQueue } from "@parley/server-kit/sse/eventQueue";
import type { ReplyInProgressEntry } from "@parley/server-kit/memory/repliesInProgress";
import {
  withTranscripts,
  type TranscriptLabel,
} from "@parley/server-kit/transcription/promptBlock";
import * as data from "../data";
import { CTX_KEYS } from "../keys";
import {
  buildMessage,
  chatAI,
  chatImageInput,
  generateTitle,
  programOf,
  SessionGoneError,
} from "../ai/chat/ai_chat_client";
import type {
  NewMessage,
  ResumeFrom,
  SessionPoint,
} from "../ai/chat/ai_chat_client";
import { withMissedTurns, type MissedTurn } from "../ai/chat/handoff";
import { logger, messageOf } from "@parley/server-kit/runtime/logger";
import * as files from "../files";
import type { MessageAttachmentInput } from "../schema/messages.schema";
import { EVERYONE, eventHub } from "../sse/hub";
import * as memory from "../memory";

const log = logger.child({ controller: "messages" });

const FALLBACK_CONVERSATION_TITLE_CHARS = 80;

async function titleForFirstTurn(content: string, conversationId: string) {
  const fallback = content
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, FALLBACK_CONVERSATION_TITLE_CHARS);

  try {
    return (
      (await generateTitle(
        "conversation",
        content,
        await memory.chatCatalog.helper(),
      )) || fallback
    );
  } catch (error) {
    log.warn("Conversation title generation failed", {
      conversationId,
      error: messageOf(error),
    });
    return fallback;
  }
}

function toMessageJson(
  row: data.messages.MessageRow,
  images: data.images.ResolvedImage[] = [],
  transcripts: data.transcripts.StoredTranscriptAttachment[] = [],
): ChatMessage {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    chosenModelId: row.chosenModelId,
    stopped: row.stopped,
    sources: row.sources,
    reasoning: row.reasoning,
    conversationId: row.conversationId,
    createdAt: row.createdAt.toISOString(),
    attachments: images,
    transcriptAttachments: transcripts.map(
      ({ charCount: _charCount, ...attachment }) => attachment,
    ),
  };
}

/** Assistant turns never carry images, so they're not worth looking up. */
function userMessageIds(
  rows: readonly { id: string; role: data.messages.MessageRow["role"] }[],
) {
  return rows.filter((row) => row.role === "user").map((row) => row.id);
}

/** GET /conversations/:conversationId/messages — full history, oldest first. */
export async function handleListMessages(c: Context) {
  const conversationId = c.get(CTX_KEYS.conversationId);

  // Read before the rows: a reply that ends in between is then in both,
  // until the replyFinished it sends has the client read again, rather than
  // in neither, with nothing to say it's missing.
  const replyInProgress = memory.repliesInProgress.find(conversationId);

  // The conversation and its rows are independent reads; the rows
  // are simply discarded on the 404 path.
  const [conversation, rows] = await Promise.all([
    data.conversations.findConversation(conversationId),
    data.messages.findConversationMessages(conversationId),
  ]);

  if (!conversation) return c.json({ message: "Conversation not found" }, 404);

  const messageIds = userMessageIds(rows);
  const [imagesByMessageId, transcriptsByMessageId] = await Promise.all([
    data.images.resolveMessageImages(messageIds),
    data.transcripts.findMessageTranscriptAttachments(messageIds),
  ]);

  return c.json({
    lastMessageId: conversation.lastMessageId,
    messages: rows.map((row) =>
      toMessageJson(
        row,
        imagesByMessageId.get(row.id),
        transcriptsByMessageId.get(row.id),
      ),
    ),
    replyInProgress,
  } satisfies MessagesResponse);
}

async function unclaimConversationSafely(
  conversationId: string,
  claimToken: string,
) {
  try {
    await data.conversations.unclaimConversationTurn(
      conversationId,
      claimToken,
    );
  } catch (error) {
    log.error("Failed to release conversation turn claim", error, {
      conversationId,
    });
  }
}

/**
 * Lets go of a turn that won't be saved. A failed read does not cancel
 * acquisition; settle it before releasing anything.
 */
async function releaseClaims(
  messageInput: MessageRequest,
  claimPromises: readonly [Promise<string | null>, Promise<boolean>],
  claimToken: string,
) {
  await Promise.allSettled(claimPromises);
  await data.attachments.unclaimAttachments(claimToken).catch(() => {});
  await unclaimConversationSafely(messageInput.conversationId, claimToken);
}

type MessageRequest = {
  conversationId: string;
  content: string;
  chosenModelId: string;
  reasoningEffort: ReasoningEffort | undefined;
  webSearch: boolean;
  permissionMode: PermissionMode | undefined;
  attachmentIds: string[];
  imageUploadIds: string[];
  audioUploadIds: string[];
  expectedLastMessageId: string | null;
};

function messageRequestFrom(c: Context): MessageRequest {
  const attachments: MessageAttachmentInput[] = c.get(
    CTX_KEYS.messageAttachmentsIds,
  );
  return {
    conversationId: c.get(CTX_KEYS.conversationId),
    content: c.get(CTX_KEYS.messageContent),
    chosenModelId: c.get(CTX_KEYS.chosenModelId),
    reasoningEffort: c.get(CTX_KEYS.reasoningEffort),
    webSearch: c.get(CTX_KEYS.webSearch) ?? false,
    permissionMode: c.get(CTX_KEYS.permissionMode),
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
    expectedLastMessageId: c.get(CTX_KEYS.lastMessageId),
  };
}

class MessageRequestError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly body: { message: string },
  ) {
    super(body.message);
  }
}

function mergeTranscriptsIntoContent(
  messageInput: MessageRequest,
  transcriptsByAudioUploadId: Map<
    string,
    { content: string; label: TranscriptLabel }
  >,
) {
  const transcripts = messageInput.audioUploadIds.flatMap(
    (audioUploadId) => transcriptsByAudioUploadId.get(audioUploadId) ?? [],
  );
  return withTranscripts(messageInput.content, transcripts);
}

type PreparedTurn = {
  message: NewMessage;
  resumeFrom: ResumeFrom | undefined;
  /** The chat's project instructions; "" for a chat in no project. */
  instructions: string;
};

/**
 * Where the turn goes on from: the chosen model's program's own last reply in
 * the chat. It branches from there when the session doesn't end at that reply,
 * since what came after either isn't saved or is told to it again as missed
 * messages. A new session when the program has never answered here.
 */
function resumeFromPoint(
  reply: data.messages.ResumePoint["reply"],
): ResumeFrom | undefined {
  if (!reply) return undefined;
  return { point: reply.session, branch: !reply.atHead };
}

/** The messages a program missed, with their images and transcripts. */
async function missedTurns(
  missed: readonly data.messages.MissedMessage[],
): Promise<MissedTurn[]> {
  return Promise.all(
    missed.map(async (message) => ({
      role: message.role,
      content: withTranscripts(message.content, message.transcripts),
      model: message.chosenModelId,
      images: await Promise.all(
        message.imageUploadIds.map(({ uploadId, mimeType }) =>
          chatImageInput(files.pathOf({ kind: "image", uploadId }), mimeType),
        ),
      ),
    })),
  );
}

/**
 * Settles the claim, the reservations and everything the turn reads in one
 * batch, then checks all of it. Throws a MessageRequestError for anything
 * that stops the turn. `beforeMessageId` goes on from before a message instead
 * of from the last reply: an edit replaces that message and everything after
 * it.
 */
async function prepareMessageTurn(
  messageInput: MessageRequest,
  claimPromises: readonly [Promise<string | null>, Promise<boolean>],
  beforeMessageId?: string,
): Promise<PreparedTurn> {
  const [
    acquiredClaimToken,
    attachmentsReserved,
    resolvedImages,
    transcriptsByAudioUploadId,
    resumePoint,
    instructions,
  ] = await Promise.all([
    ...claimPromises,
    data.images.resolveImages(messageInput.imageUploadIds),
    data.transcripts.findTranscripts(messageInput.audioUploadIds),
    data.messages.findResumePoint(
      messageInput.conversationId,
      programOf(messageInput.chosenModelId),
      beforeMessageId,
    ),
    data.projects.findConversationInstructions(messageInput.conversationId),
  ]);

  if (!acquiredClaimToken) {
    const conversation = await data.conversations.findConversation(
      messageInput.conversationId,
    );
    throw conversation
      ? new MessageRequestError(409, {
          message: "Conversation changed or a response is already in progress",
        })
      : new MessageRequestError(404, { message: "Conversation not found" });
  }
  if (resolvedImages.length !== messageInput.imageUploadIds.length) {
    throw new MessageRequestError(404, { message: "Image not found" });
  }
  if (transcriptsByAudioUploadId.size !== messageInput.audioUploadIds.length) {
    throw new MessageRequestError(404, { message: "Transcript not found" });
  }
  if (
    resolvedImages.length > 0 &&
    !(await memory.chatCatalog.find(messageInput.chosenModelId))?.acceptsImages
  ) {
    throw new MessageRequestError(400, {
      message: "Invalid model: must accept image input",
    });
  }
  if (!attachmentsReserved) {
    throw new MessageRequestError(404, { message: "Attachment not found" });
  }

  const message = buildMessage(
    mergeTranscriptsIntoContent(messageInput, transcriptsByAudioUploadId),
    await Promise.all(
      resolvedImages.map(({ imageUploadId, mimeType }) =>
        chatImageInput(
          files.pathOf({ kind: "image", uploadId: imageUploadId }),
          mimeType,
        ),
      ),
    ),
  );
  return {
    message: withMissedTurns(await missedTurns(resumePoint.missed), message),
    resumeFrom: resumeFromPoint(resumePoint.reply),
    instructions,
  };
}

/**
 * Drops a message and everything after it, under the claim this turn already
 * holds, and releases the images that lose their last link. Only a user
 * message can be replaced; the check happens before anything is deleted.
 */
async function deleteMessageTail(
  messageInput: MessageRequest,
  claimToken: string,
  messageId: string,
) {
  const rewound = await data.messages.deleteMessage(
    messageInput.conversationId,
    messageId,
    { claimToken, onlyRole: "user" },
  );

  if (!rewound) {
    throw new MessageRequestError(404, { message: "Message not found" });
  }
  if (rewound.status === "wrong_role") {
    throw new MessageRequestError(400, {
      message: "Only user messages can be edited",
    });
  }
  if (rewound.status === "active") {
    throw new MessageRequestError(409, {
      message: "A response is already in progress",
    });
  }

  await files.delete(
    rewound.imageUploadIds.map((uploadId) => ({
      kind: "image" as const,
      uploadId,
    })),
  );
}

/**
 * Answers a turn as server-sent events: `delta` ({ delta }) per model chunk,
 * then `done` ({ lastMessageId, stopped }) once the turn is stored,
 * `cancelled` if it was stopped before any reply came, or `error`
 * ({ message }) if the model call fails. A turn rejected before the model is
 * asked gets a plain JSON error instead. The client reads the stream with
 * fetch + response.body.getReader() (EventSource can't POST).
 *
 * The run that produces the reply is decoupled from the response stream, so a
 * client that disconnects mid-stream still has its turn run to completion and
 * saved; GET .../messages is the source of truth.
 *
 * The turn owns its claim throughout: the claim and reservations are released
 * when the turn is saved, by persistAndUnclaimChatTurn in the same
 * transaction, and otherwise here or in writeReply, whatever failed.
 * `prepareTurn` settles everything the turn needs and throws if it can't run,
 * so nothing it destroys (an edit's rewind) is destroyed for a turn that was
 * never going to happen.
 */
async function streamAndPersistMessageTurn(
  c: Context,
  messageInput: MessageRequest,
  claimPromises: readonly [Promise<string | null>, Promise<boolean>],
  claimToken: string,
  prepareTurn: () => Promise<PreparedTurn>,
) {
  let prepared: PreparedTurn;
  try {
    prepared = await prepareTurn();
  } catch (error) {
    // Released before answering, so a client that retries at once doesn't
    // meet its own claim.
    await releaseClaims(messageInput, claimPromises, claimToken);
    if (error instanceof MessageRequestError) {
      return c.json(error.body, error.status);
    }
    throw error;
  }

  // An entry for this reply while it's being written, so a page reloaded
  // midway can show it and the stop button can reach it. It holds the
  // user's message too, which isn't saved until the turn is.
  const entry = memory.repliesInProgress.add(
    messageInput.conversationId,
    messageInput.content,
  );
  const sseEvents = new SSEEventQueue<ReplyStreamEvents>();

  // Not awaited: the response goes back now, and the reply is written and
  // saved whether or not the client stays to read it.
  void writeReply({
    messageInput,
    claimPromises,
    claimToken,
    prepared,
    entry,
    sseEvents,
  }).catch((error: unknown) => log.error("Writing a reply failed", error));
  return sseEvents.respond(c);
}

/**
 * Runs the model and saves the turn, pushing each piece of the reply to
 * `sseEvents`, then `done`, `cancelled` or `error`. However it ends, it ends
 * the stream, removes the reply's entry and sends `replyFinished`.
 */
async function writeReply({
  messageInput,
  claimPromises,
  claimToken,
  prepared: { message, resumeFrom, instructions },
  entry,
  sseEvents,
}: {
  messageInput: MessageRequest;
  claimPromises: readonly [Promise<string | null>, Promise<boolean>];
  claimToken: string;
  prepared: PreparedTurn;
  entry: ReplyInProgressEntry;
  sseEvents: SSEEventQueue<ReplyStreamEvents>;
}) {
  // A reply has no time limit, so the claims it holds are kept fresh for as
  // long as it runs; only a process that's gone lets them lapse.
  const renewal = setInterval(
    () =>
      void renewClaims(messageInput.conversationId, claimToken).catch(
        (error: unknown) =>
          log.warn("Renewing a reply's claims failed", {
            conversationId: messageInput.conversationId,
            error: messageOf(error),
          }),
      ),
    CLAIM_RENEW_MS,
  );
  try {
    const conversationTitlePromise =
      messageInput.expectedLastMessageId === null
        ? titleForFirstTurn(messageInput.content, messageInput.conversationId)
        : Promise.resolve(undefined);
    const sources: MessageSource[] = [];
    let reasoning = "";
    let assistantContent: string;
    let session: SessionPoint | null = null;
    let stopped = false;
    const approvals = memory.toolApprovals.open(messageInput.conversationId);
    try {
      await data.conversations.markSessionMoved(
        messageInput.conversationId,
        claimToken,
      );
      const reply = await chatAI(messageInput.chosenModelId, message, {
        resumeFrom,
        instructions,
        onDelta: async (delta) => {
          entry.append(delta);
          sseEvents.push("delta", { delta });
        },
        effort: messageInput.reasoningEffort,
        webSearch: messageInput.webSearch,
        onReasoning: (delta) => {
          reasoning += delta;
          sseEvents.push("reasoning", { delta });
        },
        onActivity: (activity) => sseEvents.push("activity", { activity }),
        onSource: (url, title) => addSource(sources, url, title),
        signal: entry.signal,
        askPermission: approvals.ask,
        permissionMode: messageInput.permissionMode,
        // What the person let earlier runs in this chat do for the session.
        carried: memory.toolApprovals.carried(messageInput.conversationId),
      });
      assistantContent = reply.text;
      session = reply.session;
      stopped = reply.interrupted;
    } catch (error) {
      // The program didn't end the turn itself in time.
      if (!entry.stopped) throw error;
      assistantContent = entry.text;
      stopped = true;
    } finally {
      approvals.close();
    }
    // A stopped reply is saved with what came before the stop; one stopped
    // before anything came isn't saved at all.
    if (stopped && assistantContent.length === 0) {
      await releaseClaims(messageInput, claimPromises, claimToken);
      sseEvents.push("cancelled", {});
      return;
    }
    const lastMessageId = await data.messages.persistAndUnclaimChatTurn({
      conversationId: messageInput.conversationId,
      content: messageInput.content,
      attachmentIds: messageInput.attachmentIds,
      chosenModelId: messageInput.chosenModelId,
      assistantContent,
      stopped,
      sources,
      reasoning,
      session,
      conversationTitle: await conversationTitlePromise,
      claimToken,
    });

    sseEvents.push("done", { lastMessageId, stopped, sources });
  } catch (error) {
    log.error("A chat turn failed", error, {
      conversationId: messageInput.conversationId,
    });
    await releaseClaims(messageInput, claimPromises, claimToken);
    sseEvents.push("error", {
      message:
        error instanceof SessionGoneError
          ? error.message
          : "Model response failed",
    });
  } finally {
    clearInterval(renewal);
    sseEvents.end();
    entry.remove();
    // For a page that was reloaded mid-reply: its stream is gone, and this is
    // how it hears the turn is saved.
    eventHub.send(EVERYONE, "replyFinished", {
      conversationId: messageInput.conversationId,
    });
  }
}

/** Often enough that a claim never comes near CLAIM_LEASE_MS old. */
const CLAIM_RENEW_MS = 60 * 1000; // 1 minute

async function renewClaims(conversationId: string, claimToken: string) {
  await Promise.all([
    data.conversations.renewConversationClaim(conversationId, claimToken),
    data.attachments.renewAttachmentClaims(claimToken),
  ]);
}

function createClaimData(messageInput: MessageRequest) {
  const claimToken = randomUUID();
  const claimPromises = [
    data.conversations.claimConversationTurn(
      messageInput.conversationId,
      messageInput.expectedLastMessageId,
      claimToken,
    ),
    data.attachments.claimAttachments(messageInput.attachmentIds, claimToken),
  ] as const;

  return [claimToken, claimPromises] as const;
}
export async function handleCreateMessage(c: Context) {
  const messageInput = messageRequestFrom(c);
  const [claimToken, claimPromises] = createClaimData(messageInput);

  return streamAndPersistMessageTurn(
    c,
    messageInput,
    claimPromises,
    claimToken,
    async () => {
      const prepared = await prepareMessageTurn(messageInput, claimPromises);

      return prepared;
    },
  );
}

/**
 * PATCH /conversations/:conversationId/messages/:messageId — replace a message
 * and everything after it with a fresh turn. The claim is taken up front, the
 * new turn is validated, and only then is the old tail dropped, so a request
 * that would be rejected takes nothing with it. The replacement is a new
 * message; the edited one is gone.
 */
export async function handlePatchMessage(c: Context) {
  const messageInput = messageRequestFrom(c);
  const messageId = c.get(CTX_KEYS.messageId);
  const [claimToken, claimPromises] = createClaimData(messageInput);

  return streamAndPersistMessageTurn(
    c,
    messageInput,
    claimPromises,
    claimToken,
    async () => {
      const prepared = await prepareMessageTurn(
        messageInput,
        claimPromises,
        messageId,
      );
      await deleteMessageTail(messageInput, claimToken, messageId);
      return prepared;
    },
  );
}

/**
 * POST /conversations/:conversationId/messages/stop — stops the reply being
 * written. Its turn's stream ends as stopping leaves it: `done` with the
 * reply saved so far, or `cancelled` if none had come.
 *
 * Its own request, because the reply stream closing isn't one: that's also
 * what a dropped connection looks like, and a reply outlives those.
 */
export function handleStopReply(c: Context) {
  return memory.repliesInProgress.stop(c.get(CTX_KEYS.conversationId))
    ? c.body(null, 204)
    : c.json({ message: "No reply in progress" }, 404);
}
