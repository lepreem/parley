import { randomUUID } from "node:crypto";
import {
  and,
  desc,
  eq,
  exists,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  Conversations,
  Projects,
  DEFAULT_CONVERSATION_TITLE,
  db,
  type Executor,
} from "../db";

const conversationColumns = {
  id: Conversations.id,
  title: Conversations.title,
  createdAt: Conversations.createdAt,
  updatedAt: Conversations.updatedAt,
  lastMessageId: Conversations.lastMessageId,
  activeTurnClaimToken: Conversations.activeTurnClaimToken,
  projectId: Conversations.projectId,
};

export type ConversationRow = Pick<
  typeof Conversations.$inferSelect,
  keyof typeof conversationColumns
>;

/**
 * Most recently active first. `updatedAt` is touched by both posting a message
 * and renaming, so a revived old conversation surfaces back to the top.
 */
export async function findConversations() {
  return db
    .select(conversationColumns)
    .from(Conversations)
    .orderBy(desc(Conversations.updatedAt), desc(Conversations.id));
}

/** Shared by every message route: null when there's no such conversation. */
export async function findConversation(conversationId: string) {
  const [row] = await db
    .select(conversationColumns)
    .from(Conversations)
    .where(eq(Conversations.id, conversationId))
    .limit(1);

  return row ?? null;
}

/**
 * How long a claimed turn may be held before another claim may take it.
 *
 * A claim is normally cleared by an explicit release, but a process that dies
 * mid-turn never gets to release. Without an expiry that conversation returns
 * 409 for good.
 *
 * A reply has no time limit, so the turn renews its claim while it runs
 * (renewConversationClaim); this only has to outlast the gap between renewals.
 */
export const CLAIM_LEASE_MS = 10 * 60 * 1000;

/**
 * No turn is holding this conversation: either nothing claimed it, or the
 * claim is old enough to assume the process holding it is gone. A row
 * predating this column has no timestamp and counts as expired — nobody can
 * release it either.
 */
export function claimIsFreeOrExpired(): SQL | undefined {
  return or(
    isNull(Conversations.activeTurnClaimToken),
    isNull(Conversations.activeTurnClaimedAt),
    lt(
      Conversations.activeTurnClaimedAt,
      new Date(Date.now() - CLAIM_LEASE_MS),
    ),
  );
}

export async function claimConversationTurn(
  conversationId: string,
  expectedLastMessageId: string | null,
  claimToken: string = randomUUID(),
) {
  const [row] = await db
    .update(Conversations)
    .set({
      activeTurnClaimToken: claimToken,
      activeTurnClaimedAt: new Date(),
      updatedAt: sql`${Conversations.updatedAt}`,
    })
    .where(
      and(
        eq(Conversations.id, conversationId),
        claimIsFreeOrExpired(),
        expectedLastMessageId === null
          ? isNull(Conversations.lastMessageId)
          : eq(Conversations.lastMessageId, expectedLastMessageId),
      ),
    )
    .returning({ id: Conversations.id });

  return row ? claimToken : null;
}

export async function unclaimConversationTurn(
  conversationId: string,
  claimToken: string,
  executor: Executor = db,
) {
  await executor
    .update(Conversations)
    .set({
      activeTurnClaimToken: null,
      activeTurnClaimedAt: null,
      updatedAt: sql`${Conversations.updatedAt}`,
    })
    .where(
      and(
        eq(Conversations.id, conversationId),
        eq(Conversations.activeTurnClaimToken, claimToken),
      ),
    );
}

/** Marks a claim as still held, now. False if it's no longer this token's. */
export async function renewConversationClaim(
  conversationId: string,
  claimToken: string,
) {
  const [row] = await db
    .update(Conversations)
    .set({
      activeTurnClaimedAt: new Date(),
      updatedAt: sql`${Conversations.updatedAt}`,
    })
    .where(
      and(
        eq(Conversations.id, conversationId),
        eq(Conversations.activeTurnClaimToken, claimToken),
      ),
    )
    .returning({ id: Conversations.id });
  return Boolean(row);
}

/** A run is about to go on with the session, past its last message. */
export async function markSessionMoved(
  conversationId: string,
  claimToken: string,
) {
  await db
    .update(Conversations)
    .set({ sessionAtHead: false, updatedAt: sql`${Conversations.updatedAt}` })
    .where(
      and(
        eq(Conversations.id, conversationId),
        eq(Conversations.activeTurnClaimToken, claimToken),
      ),
    );
}

export async function completeConversationTurn(
  conversationId: string,
  claimToken: string,
  lastMessageId: string,
  conversationTitle: string | undefined,
  sessionAtHead: boolean,
  executor: Executor = db,
) {
  const [row] = await executor
    .update(Conversations)
    .set({
      lastMessageId,
      activeTurnClaimToken: null,
      activeTurnClaimedAt: null,
      updatedAt: new Date(),
      sessionAtHead,
      ...(conversationTitle
        ? {
            title: sql<string>`case when ${Conversations.title} = ${DEFAULT_CONVERSATION_TITLE} then ${conversationTitle} else ${Conversations.title} end`,
          }
        : {}),
    })
    .where(
      and(
        eq(Conversations.id, conversationId),
        eq(Conversations.activeTurnClaimToken, claimToken),
      ),
    )
    .returning({ id: Conversations.id });

  return Boolean(row);
}

/** Omitting `title` leaves the column to its DB default. */
/**
 * Omitting `title` leaves the column to its DB default. Null when `projectId`
 * names no project: the foreign key refuses it.
 */
export async function createConversation({
  title,
  projectId,
}: { title?: string; projectId?: string } = {}) {
  try {
    const [row] = await db
      .insert(Conversations)
      .values({
        ...(title !== undefined ? { title } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      })
      .returning(conversationColumns);
    return row ?? null;
  } catch (error) {
    if (projectId !== undefined && isForeignKeyFailure(error)) return null;
    throw error;
  }
}

/**
 * Puts the chat in a project, or in none. Null when either doesn't exist.
 * Moving isn't activity, so the chat keeps its place in the list.
 */
export async function moveConversation(
  conversationId: string,
  projectId: string | null,
) {
  const [row] = await db
    .update(Conversations)
    .set({ projectId, updatedAt: sql`${Conversations.updatedAt}` })
    .where(
      and(
        eq(Conversations.id, conversationId),
        projectId === null
          ? undefined
          : exists(
              db
                .select({ id: Projects.id })
                .from(Projects)
                .where(eq(Projects.id, projectId)),
            ),
      ),
    )
    .returning(conversationColumns);

  return row ?? null;
}

function isForeignKeyFailure(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause.message.includes("FOREIGN KEY constraint failed")) return true;
  }
  return false;
}

export async function renameConversation(
  conversationId: string,
  title: string,
) {
  const [row] = await db
    .update(Conversations)
    .set({ title, updatedAt: new Date() })
    .where(eq(Conversations.id, conversationId))
    .returning(conversationColumns);

  return row ?? null;
}

/** Null when there's no such conversation, which the caller reports as a 404. */
export async function deleteConversation(conversationId: string) {
  const [row] = await db
    .delete(Conversations)
    .where(and(eq(Conversations.id, conversationId), claimIsFreeOrExpired()))
    .returning({ id: Conversations.id });

  return row ?? null;
}
