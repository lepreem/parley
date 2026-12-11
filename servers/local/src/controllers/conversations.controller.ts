import type { Context } from "hono";
import type { Conversation, ConversationsResponse } from "@parley/contract";
import { CTX_KEYS } from "../keys";
import * as files from "../files";
import * as data from "../data";

function toConversationJson(
  row: data.conversations.ConversationRow,
): Conversation {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    projectId: row.projectId,
  };
}

/** GET /conversations — every conversation, most recently active first. */
export async function handleListConversations(c: Context) {
  const rows = await data.conversations.findConversations();

  return c.json({
    conversations: rows.map(toConversationJson),
  } satisfies ConversationsResponse);
}

/** GET /conversations/:conversationId */
export async function handleGetConversation(c: Context) {
  const conversationId = c.get(CTX_KEYS.conversationId);

  const row = await data.conversations.findConversation(conversationId);

  if (!row) return c.json({ message: "Conversation not found" }, 404);
  return c.json(toConversationJson(row));
}

/**
 * POST /conversations — title optional; the DB default applies when omitted.
 * With a project, the chat starts in it.
 */
export async function handleCreateConversation(c: Context) {
  const title: string | undefined = c.get(CTX_KEYS.conversationTitle);
  const projectId: string | undefined = c.get(CTX_KEYS.projectId);

  const row = await data.conversations.createConversation({
    ...(title !== undefined ? { title } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  });
  if (!row) return c.json({ message: "Project not found" }, 404);

  return c.json(toConversationJson(row), 201);
}

/** PUT /conversations/:conversationId/project — into a project, or out of one. */
export async function handleMoveConversation(c: Context) {
  const row = await data.conversations.moveConversation(
    c.get(CTX_KEYS.conversationId),
    c.get(CTX_KEYS.projectId),
  );

  if (!row) return c.json({ message: "Conversation not found" }, 404);
  return c.json(toConversationJson(row));
}

/** PATCH /conversations/:conversationId — rename. */
export async function handlePatchConversation(c: Context) {
  const conversationId = c.get(CTX_KEYS.conversationId);
  const title: string = c.get(CTX_KEYS.conversationTitle);

  const row = await data.conversations.renameConversation(
    conversationId,
    title,
  );

  if (!row) return c.json({ message: "Conversation not found" }, 404);
  return c.json(toConversationJson(row));
}

/** DELETE /conversations/:conversationId */
export async function handleDeleteConversation(c: Context) {
  const conversationId = c.get(CTX_KEYS.conversationId);

  // Keep the candidates before their message links cascade away. Uploads still
  // referenced by another conversation are filtered out after the delete.
  const imageUploadIds =
    await data.images.findConversationImageAttachmentIds(conversationId);

  const row = await data.conversations.deleteConversation(conversationId);

  if (!row) {
    const conversation =
      await data.conversations.findConversation(conversationId);
    if (!conversation)
      return c.json({ message: "Conversation not found" }, 404);
    return c.json({ message: "A response is already in progress" }, 409);
  }

  const deletedImageAttachmentIds =
    await data.images.deleteUnlinkedUnreservedImageAttachments(imageUploadIds);
  await files.delete(
    deletedImageAttachmentIds.map((uploadId) => ({ kind: "image", uploadId })),
  );
  return c.json({ message: "Conversation deleted" }, 200);
}
