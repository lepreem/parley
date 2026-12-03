/**
 * Tools whose work goes on after their route answers. Such a tool is marked
 * `async` where it's declared; the work is described by an AsyncSource,
 * which the code doing the work registers (install() in index.ts):
 *
 *   1. The model calls the tool. The route answers at once, with the work's
 *      id; the model is told the result comes later, and says so.
 *   2. The reply is saved with the call, pending (data.asyncToolCalls).
 *   3. The work ends. Whatever did it calls workMayBeDone(), which goes
 *      through the queue to whichever instance takes it.
 *   4. That instance asks the source whether the work really is over, marks
 *      the calls waiting on it ready, and the chat code asks the model again
 *      with the source's result, as a new message (turns.resumeCalls).
 *
 * A message lost on the way is made up for by a sweep (src/recurring/).
 */

import type { MessageAttachmentInput } from "@parley/contract";
import { logger } from "@parley/server-kit/runtime/logger";
import * as data from "../data";
import * as mq from "../message-queue";

const log = logger.child({ component: "agent-tools" });

/** The kinds of work a tool can leave going. */
export type AsyncKind = "audioJob";

/** What the model is asked again with, once the work is over. */
export type AsyncResult = {
  /** Read by the model, and shown to the user in the chat. */
  text: string;
  /** What the work made, attached to the message as the user's would be. */
  attachments: MessageAttachmentInput[];
};

/** One kind of work, as the code doing it describes it. */
export type AsyncSource = {
  kind: AsyncKind;
  /** Whether the user's work is over, whether it worked or not. */
  isFinished(userId: string, resourceId: string): Promise<boolean>;
  /** What came of it. Only asked once isFinished says it's over. */
  resultOf(userId: string, resourceId: string): Promise<AsyncResult>;
};

/** A call the model made whose work is under way, as its reply saves it. */
export type StartedAsyncCall = {
  toolName: string;
  kind: AsyncKind;
  resourceId: string;
};

/** What the model reads after the route's answer, for an async tool. */
export const STARTED_NOTE =
  "This goes on in the background. Its result will come to you as a new message in this chat once it's done. Tell the user, briefly, and end your reply: don't call the tool again or wait for it.";

/**
 * Says the work may be over, for the calls waiting on it. Never throws: a
 * message that doesn't get through is picked up by the sweep instead.
 */
export function workMayBeDone(
  kind: AsyncKind,
  resourceId: string,
  userId: string,
) {
  mq.publish(mq.queues.RESUME_AGENT_TOOL_CALLS, {
    kind,
    resourceId,
    userId,
  }).catch((error: unknown) =>
    log.error("Failed to announce finished work", error, { kind, resourceId }),
  );
}

/**
 * The calls waiting on this work that are now ready for the model, if the
 * work really is over: the news can come before it is, as when a reply
 * asks right after it's saved.
 */
export async function readyCallsFor(
  sources: ReadonlyMap<string, AsyncSource>,
  {
    kind,
    resourceId,
    userId,
  }: { kind: string; resourceId: string; userId: string },
): Promise<string[]> {
  const source = sources.get(kind);
  if (!source) {
    log.warn("No source for finished work", { kind });
    return [];
  }
  if (!(await source.isFinished(userId, resourceId))) return [];
  return data.asyncToolCalls.markReady(kind, resourceId, userId);
}
