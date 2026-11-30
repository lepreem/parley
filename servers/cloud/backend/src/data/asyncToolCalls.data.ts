import { and, asc, eq, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { AsyncToolCalls, db, type Executor } from "../db";
import * as conversations from "./conversations.data";

type AsyncToolCallRow = typeof AsyncToolCalls.$inferSelect;

/** A call the model made in a reply, saved with that reply. */
export type NewAsyncToolCall = Pick<
  AsyncToolCallRow,
  | "userId"
  | "conversationId"
  | "toolName"
  | "kind"
  | "resourceId"
  | "tier"
  | "chosenModelId"
  | "reasoningEffort"
  | "webSearch"
>;

/** How many times the model is asked with a result before the call fails. */
const MAX_RESUME_ATTEMPTS = 3;

/** As many rows as one sweep looks at. */
const SWEEP_BATCH = 50;

/** Saves the calls a reply made, pending, in the transaction saving it. */
export async function createCalls(
  calls: readonly NewAsyncToolCall[],
  messageId: string,
  executor: Executor = db,
) {
  if (calls.length === 0) return;
  await executor
    .insert(AsyncToolCalls)
    .values(calls.map((call) => ({ ...call, messageId })));
}

/**
 * Marks the calls waiting on this work ready, and returns their ids. Only the
 * pending ones change, so two instances hearing the same news can't both
 * take a call.
 */
export async function markReady(
  kind: string,
  resourceId: string,
  userId: string,
) {
  const rows = await db
    .update(AsyncToolCalls)
    .set({ status: "ready" })
    .where(
      and(
        eq(AsyncToolCalls.kind, kind),
        eq(AsyncToolCalls.resourceId, resourceId),
        eq(AsyncToolCalls.userId, userId),
        eq(AsyncToolCalls.status, "pending"),
      ),
    )
    .returning({ id: AsyncToolCalls.id });
  return rows.map((row) => row.id);
}

/** The work calls are still waiting on, oldest first, for the sweep to look at. */
export async function findPending() {
  return db
    .select({
      kind: AsyncToolCalls.kind,
      resourceId: AsyncToolCalls.resourceId,
      userId: AsyncToolCalls.userId,
    })
    .from(AsyncToolCalls)
    .where(eq(AsyncToolCalls.status, "pending"))
    .groupBy(
      AsyncToolCalls.kind,
      AsyncToolCalls.resourceId,
      AsyncToolCalls.userId,
    )
    .orderBy(sql`min(${AsyncToolCalls.createdAt})`)
    .limit(SWEEP_BATCH);
}

/**
 * A call no instance is asking the model about: ready, or claimed by an
 * instance that has since gone (its claim is older than a turn's lease).
 */
function isResumable(): SQL | undefined {
  return or(
    eq(AsyncToolCalls.status, "ready"),
    and(
      eq(AsyncToolCalls.status, "resuming"),
      or(
        isNull(AsyncToolCalls.resumeClaimedAt),
        lt(
          AsyncToolCalls.resumeClaimedAt,
          new Date(Date.now() - conversations.CLAIM_LEASE_MS),
        ),
      ),
    ),
  );
}

/** Calls whose result is due to the model, oldest first. */
export async function findResumable() {
  const rows = await db
    .select({ id: AsyncToolCalls.id })
    .from(AsyncToolCalls)
    .where(isResumable())
    .orderBy(asc(AsyncToolCalls.createdAt))
    .limit(SWEEP_BATCH);
  return rows.map((row) => row.id);
}

/**
 * Takes a call to ask the model with its result, counting the attempt. Null
 * when another instance has it, or it's resumed, failed or gone.
 */
export async function claimForResume(id: string) {
  const [row] = await db
    .update(AsyncToolCalls)
    .set({
      status: "resuming",
      resumeClaimedAt: new Date(),
      attempts: sql`${AsyncToolCalls.attempts} + 1`,
    })
    .where(and(eq(AsyncToolCalls.id, id), isResumable()))
    .returning();
  return row ?? null;
}

/** The result and the model's answer are saved: in that same transaction. */
export async function markResumed(id: string, executor: Executor = db) {
  await executor
    .update(AsyncToolCalls)
    .set({ status: "resumed", resumeClaimedAt: null })
    .where(eq(AsyncToolCalls.id, id));
}

/**
 * Hands a call back after asking the model didn't get saved: ready to try
 * again, or failed once it's been tried MAX_RESUME_ATTEMPTS times. A call
 * that found the chat busy wasn't `attempted`, so that try isn't counted.
 */
export async function releaseResume(
  id: string,
  { attempted }: { attempted: boolean },
) {
  const attempts = attempted
    ? sql`${AsyncToolCalls.attempts}`
    : sql`${AsyncToolCalls.attempts} - 1`;
  await db
    .update(AsyncToolCalls)
    .set({
      attempts,
      status: sql`case when ${attempts} >= ${MAX_RESUME_ATTEMPTS}
        then 'failed'::async_tool_call_status
        else 'ready'::async_tool_call_status end`,
      resumeClaimedAt: null,
    })
    .where(
      and(eq(AsyncToolCalls.id, id), eq(AsyncToolCalls.status, "resuming")),
    );
}
