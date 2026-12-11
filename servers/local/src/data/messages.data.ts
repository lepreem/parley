import type { MessageSource } from "@parley/contract";
import { and, asc, desc, eq, gt, lt, or, sql } from "drizzle-orm";
import type { TranscriptLabel } from "@parley/server-kit/transcription/promptBlock";
import {
  Attachments,
  AudioTranscriptionJobs,
  ChatMessageAttachmentLinks,
  ChatMessages,
  Conversations,
  TranscriptContents,
  db,
  type Executor,
  type StoredSession,
} from "../db";
import * as images from "./images.data";
import * as conversations from "./conversations.data";
import * as messageAttachmentLinks from "./messageAttachmentLinks.data";
import * as attachments from "./attachments.data";

/**
 * The columns a message is exposed through — every read feeding `toMessageJson`
 * projects exactly these, so `updatedAt` never leaves the table.
 */
const messageColumns = {
  id: ChatMessages.id,
  role: ChatMessages.role,
  content: ChatMessages.content,
  chosenModelId: ChatMessages.chosenModelId,
  stopped: ChatMessages.stopped,
  sources: ChatMessages.sources,
  reasoning: ChatMessages.reasoning,
  conversationId: ChatMessages.conversationId,
  createdAt: ChatMessages.createdAt,
};

type MessageCursor = Pick<
  typeof ChatMessages.$inferSelect,
  "id" | "roleOrder" | "createdAt"
>;

/**
 * Messages are ordered by (createdAt, roleOrder, id), so a cursor comparison has to
 * walk that tuple rather than compare one column. `side` picks the direction:
 * `gt` for what follows the cursor, `lt` for what precedes it.
 */
function messageIsOn(side: typeof gt | typeof lt, cursor: MessageCursor) {
  return or(
    side(ChatMessages.createdAt, cursor.createdAt),
    and(
      eq(ChatMessages.createdAt, cursor.createdAt),
      side(ChatMessages.roleOrder, cursor.roleOrder),
    ),
    and(
      eq(ChatMessages.createdAt, cursor.createdAt),
      eq(ChatMessages.roleOrder, cursor.roleOrder),
      side(ChatMessages.id, cursor.id),
    ),
  );
}

const messageIsAfter = (cursor: MessageCursor) => messageIsOn(gt, cursor);
const messageIsBefore = (cursor: MessageCursor) => messageIsOn(lt, cursor);

export type MessageRow = Pick<
  typeof ChatMessages.$inferSelect,
  keyof typeof messageColumns
>;

/** Full history for a conversation, oldest first. */
export async function findConversationMessages(conversationId: string) {
  return db
    .select(messageColumns)
    .from(ChatMessages)
    .where(eq(ChatMessages.conversationId, conversationId))
    .orderBy(
      asc(ChatMessages.createdAt),
      asc(ChatMessages.roleOrder),
      asc(ChatMessages.id),
    );
}

/**
 * Where a turn picks up a program's session, and what the chat holds that the
 * session doesn't: the messages written since that program's last reply, while
 * another program ran the chat, or before the app kept sessions at all.
 */
export type ResumePoint = {
  /** That program's last reply in the chat; null when it has none. */
  reply: {
    session: StoredSession;
    /** The session ends at this reply, so a turn can simply go on with it. */
    atHead: boolean;
  } | null;
  /** Oldest first. Empty when the program's reply is the chat's last. */
  missed: MissedMessage[];
};

export type MissedMessage = {
  role: MessageRow["role"];
  content: string;
  /** The model that wrote a reply; null for the person's messages. */
  chosenModelId: string | null;
  transcripts: { content: string; label: TranscriptLabel }[];
  imageUploadIds: { uploadId: string; mimeType: string }[];
};

/**
 * Only messages before `beforeMessageId`, when an edit replaces it. Same order
 * as messageIsOn: created_at, then role_order, then id.
 */
function beforeBound(conversationId: string, beforeMessageId?: string) {
  if (beforeMessageId === undefined) return undefined;
  return sql`(
      ${ChatMessages.createdAt},
      ${ChatMessages.roleOrder},
      ${ChatMessages.id}
    ) < (
      select
        bound.${sql.identifier(ChatMessages.createdAt.name)},
        bound.${sql.identifier(ChatMessages.roleOrder.name)},
        bound.${sql.identifier(ChatMessages.id.name)}
      from ${ChatMessages} as bound
      where bound.${sql.identifier(ChatMessages.id.name)} = ${beforeMessageId}
        and bound.${sql.identifier(ChatMessages.conversationId.name)} = ${conversationId}
    )`;
}

/**
 * Where `program` picks the chat up: its last reply (before the edited
 * message, for an edit), and everything after that it hasn't seen.
 */
export async function findResumePoint(
  conversationId: string,
  program: string,
  beforeMessageId?: string,
): Promise<ResumePoint> {
  const bound = beforeBound(conversationId, beforeMessageId);
  const [reply] = await db
    .select({
      id: ChatMessages.id,
      roleOrder: ChatMessages.roleOrder,
      createdAt: ChatMessages.createdAt,
      session: ChatMessages.session,
      sessionAtHead: Conversations.sessionAtHead,
    })
    .from(ChatMessages)
    .innerJoin(Conversations, eq(Conversations.id, ChatMessages.conversationId))
    .where(
      and(
        eq(ChatMessages.conversationId, conversationId),
        eq(ChatMessages.role, "assistant"),
        sql`json_extract(${ChatMessages.session}, '$.program') = ${program}`,
        bound,
      ),
    )
    .orderBy(
      desc(ChatMessages.createdAt),
      desc(ChatMessages.roleOrder),
      desc(ChatMessages.id),
    )
    .limit(1);

  const missed = await findMissedMessages(conversationId, reply, bound);
  return {
    reply: reply?.session
      ? {
          session: reply.session,
          // What an edit follows isn't where the session ends: the edited
          // message is. Nor is a reply other messages came after.
          atHead:
            reply.sessionAtHead &&
            beforeMessageId === undefined &&
            missed.length === 0,
        }
      : null,
    missed,
  };
}

async function findMissedMessages(
  conversationId: string,
  after: MessageCursor | undefined,
  bound: ReturnType<typeof beforeBound>,
): Promise<MissedMessage[]> {
  const rows = await db
    .select({
      id: ChatMessages.id,
      role: ChatMessages.role,
      content: ChatMessages.content,
      chosenModelId: ChatMessages.chosenModelId,
      attachmentId: Attachments.attachmentId,
      kind: Attachments.kind,
      mimeType: Attachments.mimeType,
      name: Attachments.fileName,
      transcript: TranscriptContents.content,
      source: AudioTranscriptionJobs.source,
      youtubeVideoId: AudioTranscriptionJobs.youtubeVideoId,
    })
    .from(ChatMessages)
    .leftJoin(
      ChatMessageAttachmentLinks,
      eq(ChatMessageAttachmentLinks.messageId, ChatMessages.id),
    )
    .leftJoin(
      Attachments,
      eq(Attachments.attachmentId, ChatMessageAttachmentLinks.attachmentId),
    )
    .leftJoin(
      TranscriptContents,
      eq(TranscriptContents.audioUploadId, Attachments.attachmentId),
    )
    .leftJoin(
      AudioTranscriptionJobs,
      eq(AudioTranscriptionJobs.audioUploadId, Attachments.attachmentId),
    )
    .where(
      and(
        eq(ChatMessages.conversationId, conversationId),
        after ? messageIsAfter(after) : undefined,
        bound,
      ),
    )
    .orderBy(
      asc(ChatMessages.createdAt),
      asc(ChatMessages.roleOrder),
      asc(ChatMessages.id),
      asc(ChatMessageAttachmentLinks.position),
    );

  const byId = new Map<string, MissedMessage>();
  for (const row of rows) {
    let message = byId.get(row.id);
    if (!message) {
      message = {
        role: row.role,
        content: row.content,
        chosenModelId: row.role === "assistant" ? row.chosenModelId : null,
        transcripts: [],
        imageUploadIds: [],
      };
      byId.set(row.id, message);
    }
    if (row.attachmentId === null || row.name === null) continue;
    if (row.kind === "image" && row.mimeType) {
      message.imageUploadIds.push({
        uploadId: row.attachmentId,
        mimeType: row.mimeType,
      });
    } else if (row.transcript !== null && row.source !== null) {
      message.transcripts.push({
        content: row.transcript,
        label: {
          name: row.name,
          source: row.source,
          youtubeVideoId: row.youtubeVideoId,
        },
      });
    }
  }
  return [...byId.values()];
}

async function createMessage(
  message: {
    role: "user" | "assistant";
    content: string;
    conversationId: string;
    chosenModelId?: string;
    stopped?: boolean;
    sources?: MessageSource[];
    reasoning?: string;
    session?: StoredSession | null;
  },
  executor: Executor = db,
) {
  const [row] = await executor
    .insert(ChatMessages)
    .values(message)
    .returning(messageColumns);

  return row;
}

/**
 * Deletes a message and everything after it, moving the conversation head
 * back, for an edit, which rewinds under the claim it already holds
 * (`claimToken`). A turn someone else claimed blocks it, unless its lease has
 * run out.
 * `onlyRole` refuses a message of any other role, before anything is deleted.
 *
 * Scoped by conversation, so a message id from another conversation doesn't
 * delete through this route. Null when nothing matched, which the caller
 * reports as a 404.
 */
export async function deleteMessage(
  conversationId: string,
  messageId: string,
  options: { claimToken: string; onlyRole?: MessageRow["role"] },
) {
  return db.transaction(async (tx) => {
    const [conversation] = await tx
      .select({
        activeTurnClaimToken: Conversations.activeTurnClaimToken,
        claimIsFree: sql`${conversations.claimIsFreeOrExpired()}`.mapWith(
          Boolean,
        ),
      })
      .from(Conversations)
      .where(eq(Conversations.id, conversationId))
      .limit(1);

    if (!conversation) return null;
    if (
      !conversation.claimIsFree &&
      conversation.activeTurnClaimToken !== options.claimToken
    )
      return { status: "active" } as const;

    const [targetMessage] = await tx
      .select({
        id: ChatMessages.id,
        role: ChatMessages.role,
        roleOrder: ChatMessages.roleOrder,
        createdAt: ChatMessages.createdAt,
      })
      .from(ChatMessages)
      .where(
        and(
          eq(ChatMessages.id, messageId),
          eq(ChatMessages.conversationId, conversationId),
        ),
      )
      .limit(1);

    if (!targetMessage) return null;
    if (options.onlyRole && targetMessage.role !== options.onlyRole)
      return { status: "wrong_role" } as const;

    const [newHead] = await tx
      .select({ id: ChatMessages.id })
      .from(ChatMessages)
      .where(
        and(
          eq(ChatMessages.conversationId, conversationId),
          messageIsBefore(targetMessage),
        ),
      )
      .orderBy(
        desc(ChatMessages.createdAt),
        desc(ChatMessages.roleOrder),
        desc(ChatMessages.id),
      )
      .limit(1);

    const deleteFilter = and(
      eq(ChatMessages.conversationId, conversationId),
      or(eq(ChatMessages.id, targetMessage.id), messageIsAfter(targetMessage)),
    );
    const imageRows = await tx
      .select({ imageUploadId: Attachments.attachmentId })
      .from(ChatMessageAttachmentLinks)
      .innerJoin(
        Attachments,
        eq(Attachments.attachmentId, ChatMessageAttachmentLinks.attachmentId),
      )
      .innerJoin(
        ChatMessages,
        eq(ChatMessageAttachmentLinks.messageId, ChatMessages.id),
      )
      .where(and(eq(Attachments.kind, "image"), deleteFilter));

    const deletedMessages = await tx
      .delete(ChatMessages)
      .where(deleteFilter)
      .returning({ id: ChatMessages.id });

    const deletedImageUploadIds =
      await images.deleteUnlinkedUnreservedImageAttachments(
        imageRows.map((image) => image.imageUploadId),
        tx,
      );

    await tx
      .update(Conversations)
      .set({ lastMessageId: newHead?.id ?? null, updatedAt: new Date() })
      .where(eq(Conversations.id, conversationId));

    return {
      status: "deleted",
      ids: deletedMessages.map((message) => message.id),
      imageUploadIds: deletedImageUploadIds,
      lastMessageId: newHead?.id ?? null,
    } as const;
  });
}

/**
 * Persists a completed turn as one transaction: the user message, its
 * attachments, the assistant reply, and the conversation's new head.
 * All-or-nothing, so a mid-write failure can't leave a turn half-recorded — a
 * user message with no reply, or a reply the conversation never points at.
 *
 * It also unclaims the turn: the conversation's claim and the attachments'
 * reservations go in the same transaction. Releasing the claim with the new
 * head means a crash after the commit can't leave the conversation locked
 * until the lease runs out, and the claim check refuses the write if this
 * turn's lease was lost to another.
 */
export async function persistAndUnclaimChatTurn(turn: {
  conversationId: string;
  content: string;
  attachmentIds: readonly string[];
  chosenModelId: string;
  assistantContent: string;
  /** The reply was stopped partway, so `assistantContent` is what came. */
  stopped?: boolean;
  sources?: MessageSource[];
  reasoning?: string;
  /** Where the reply left its program's session, when that's known. */
  session: StoredSession | null;
  conversationTitle?: string;
  claimToken: string;
}) {
  return db.transaction(async (tx) => {
    const userMessage = await createMessage(
      {
        role: "user",
        content: turn.content,
        conversationId: turn.conversationId,
      },
      tx,
    );
    const [assistantMessage] = await Promise.all([
      createMessage(
        {
          role: "assistant",
          content: turn.assistantContent,
          chosenModelId: turn.chosenModelId,
          stopped: turn.stopped ?? false,
          sources: turn.sources ?? [],
          reasoning: turn.reasoning ?? "",
          session: turn.session,
          conversationId: turn.conversationId,
        },
        tx,
      ),
      messageAttachmentLinks.linkAttachmentsToMessage(
        userMessage.id,
        turn.attachmentIds,
        tx,
      ),
    ]);
    const completed = await conversations.completeConversationTurn(
      turn.conversationId,
      turn.claimToken,
      assistantMessage.id,
      turn.conversationTitle,
      turn.session !== null,
      tx,
    );
    if (!completed) throw new Error("Conversation turn claim was lost");

    await attachments.unclaimAttachments(turn.claimToken, tx);

    return assistantMessage.id;
  });
}
