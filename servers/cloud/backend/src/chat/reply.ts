/**
 * A turn's reply, from when the response goes back: asking the model, saving
 * the turn, and the server-sent events the client reads meanwhile.
 *
 * Everything the model does lands on the reply's Draft: its words, the pages
 * it finds and reads, the tools it calls. The Draft streams each to the
 * client as it comes, and is what gets saved at the end.
 *
 * The events: `delta` ({ delta }) per model chunk, `activity` ({ activity })
 * when it starts a search or opens a page, `reasoning` ({ delta }) per piece
 * of its thinking, and `toolCall` ({ name }) as the
 * model starts each call to one of Parley's own routes; then `done`
 * ({ lastMessageId, stopped, sources, stats }) once the turn is stored,
 * `cancelled` if it was stopped before any reply came, or `error`
 * ({ message }) if the model call failed. The client reads the stream with
 * fetch + response.body.getReader() (EventSource can't POST).
 */

import type { Context } from "hono";
import type {
  ReplyActivity,
  ReplyStreamEvents,
  TurnStats,
} from "@parley/contract";
import type { ReplyInProgressEntry } from "@parley/server-kit/memory/repliesInProgress";
import { logger, messageOf } from "@parley/server-kit/runtime/logger";
import { SSEEventQueue } from "@parley/server-kit/sse/eventQueue";
import {
  addSource,
  addUnreadPage,
  withoutPageText,
  type StoredSource,
} from "@parley/server-kit/webSources";
import * as data from "../data";
import { chat } from "../ai";
import * as agentTools from "../agentTools";
import * as memory from "../memory";
import {
  measureStep,
  msSince,
  stepsInOrder,
  type TurnMetrics,
} from "../metrics/turnMetrics";
import { eventHub } from "../sse/hub";
import {
  attachmentIds,
  countImageInputs,
  countMessagesInContextWindow,
  type Plan,
} from "./plan";
import type { TurnClaim, TurnInput } from "./turn";

const log = logger.child({ component: "chat-turn" });

const FALLBACK_CONVERSATION_TITLE_CHARS = 80;

/**
 * The most of one page a reply keeps for the turns after it. The web tools
 * read at most 8,000 tokens of a page, about 32,000 characters, so this only
 * stops a page that came back longer than asked.
 */
const MAX_PAGE_CHARS = 40_000;

/**
 * Asks the model, saves the turn, and ends the stream however it goes:
 * `done` once it's saved, `cancelled` if it was stopped before anything
 * came, `error` if the model failed. Saving lets go of the claim in the same
 * transaction; any other ending lets go of it here. Returns which it was.
 */
export async function writeReply(
  input: TurnInput,
  plan: Plan,
  lock: TurnClaim,
  reply: Reply,
): Promise<"saved" | "cancelled" | "failed"> {
  try {
    // A conversation's first turn is named alongside its reply.
    const title =
      input.head === null ? titleFor(input) : Promise.resolve(undefined);

    const { draft } = reply;
    const content = await askModel(input, plan, draft);
    if (content === null) {
      await lock.release();
      reply.cancelled();
      return "cancelled";
    }

    const lastMessageId = await saveTurn(input, plan, draft, content, {
      lock,
      title: await title,
    });
    reply.done(lastMessageId, plan.contextStats);
    // Work quick enough to finish while the model was still writing said
    // so before its call was saved, to nobody: it's checked again now.
    for (const call of draft.asyncCalls) {
      agentTools.workMayBeDone(call.kind, call.resourceId, input.userId);
    }
    return "saved";
  } catch (error) {
    // Released before the client is told, so a retry sent at once doesn't
    // meet its own claim. Never throws.
    await lock.release();
    reply.failed(error);
    return "failed";
  } finally {
    reply.close();
  }
}

/* -------------------------------------------------- the draft and its stream */

/** The reply while it's written, which the stream reports as it changes. */
type Draft = {
  /**
   * Its text so far, which a page reloaded midway reads, and the signal the
   * stop button ends the model call with.
   */
  entry: ReplyInProgressEntry;
  /** What the model has thought aloud. Never sent back to it. */
  reasoning: string;
  /** The pages the model found or read. */
  sources: StoredSource[];
  /** The tools it left working in the background. */
  asyncCalls: agentTools.StartedAsyncCall[];
  /** Whether it was stopped partway; its text is what came before. */
  stopped: boolean;

  write(delta: string): void;
  think(delta: string): void;
  activity(activity: ReplyActivity): void;
  /** One of Parley's own routes, as the model starts calling it. */
  toolCall(name: string): void;
  asyncStarted(call: agentTools.StartedAsyncCall): void;
  source(url: unknown, title: unknown, content?: unknown): void;
  unreadPage(url: unknown, error: unknown): void;
  /** The model is done, stopped or not. */
  modelFinished(): void;
};

/** The reply's draft and stream, as writeReply uses them. */
export type Reply = {
  draft: Draft;
  /** The stream, as the response to the request that asked for the reply. */
  respond: (c: Context) => Response;
  /** The turn is saved: its new head, with the turn's stats. */
  done: (lastMessageId: string, context: TurnStats["context"]) => void;
  /** Stopped before anything came, so nothing was saved. */
  cancelled: () => void;
  /** The turn failed: logs why, and says so. */
  failed: (error: unknown) => void;
  /** Ends the stream and the entry, and tells the user's other pages. */
  close: () => void;
};

/**
 * Opens the reply's draft and stream. The in-progress entry holds the user's
 * message too, which isn't saved until the turn is.
 *
 * A reply to a background tool's result has no request reading its stream,
 * so the user's pages are told it started: the entry may be on another
 * instance than the one their pages read.
 */
export function openReply(input: TurnInput, metrics: TurnMetrics): Reply {
  const toolResultOf =
    input.kind === "toolResult" ? input.answers.toolName : undefined;
  const entry = memory.repliesInProgress.add(
    input.userId,
    input.conversationId,
    input.content,
    toolResultOf,
  );
  if (toolResultOf !== undefined) {
    eventHub.send(input.userId, "replyStarted", {
      conversationId: input.conversationId,
      toolResultOf,
    });
  }

  const events = new SSEEventQueue<ReplyStreamEvents>();
  const modelStartedAfterMs = msSince(metrics.startedAt);
  const timings: Pick<
    TurnStats,
    "modelStartedAfterMs" | "firstTokenAfterMs" | "modelFinishedAfterMs"
  > = {
    modelStartedAfterMs,
    firstTokenAfterMs: null,
    modelFinishedAfterMs: modelStartedAfterMs,
  };

  const draft: Draft = {
    entry,
    reasoning: "",
    sources: [],
    asyncCalls: [],
    stopped: false,
    write(delta) {
      entry.append(delta);
      if (delta.length > 0 && timings.firstTokenAfterMs === null) {
        timings.firstTokenAfterMs = msSince(metrics.startedAt);
        metrics.log.info("Message first token generated", {
          modelStartedAfterMs,
          modelTimeToFirstTokenMs:
            timings.firstTokenAfterMs - modelStartedAfterMs,
          firstTokenAfterMs: timings.firstTokenAfterMs,
        });
      }
      events.push("delta", { delta });
    },
    think(delta) {
      draft.reasoning += delta;
      events.push("reasoning", { delta });
    },
    activity: (activity) => events.push("activity", { activity }),
    toolCall: (name) => events.push("toolCall", { name }),
    asyncStarted: (call) => draft.asyncCalls.push(call),
    source: (url, title, content) =>
      addSource(
        draft.sources,
        url,
        title,
        typeof content === "string"
          ? content.slice(0, MAX_PAGE_CHARS)
          : undefined,
      ),
    unreadPage(url, error) {
      addUnreadPage(draft.sources, url);
      // Only the site: the full address can say what someone is asking
      // about. Counted by site, this says what's worth building for.
      log.info("Web page unread", {
        site:
          typeof url === "string" && URL.canParse(url)
            ? new URL(url).hostname
            : undefined,
        error,
      });
    },
    modelFinished() {
      timings.modelFinishedAfterMs = msSince(metrics.startedAt);
    },
  };

  return {
    draft,
    respond: (c) => events.respond(c),
    done: (lastMessageId, context) =>
      events.push("done", {
        lastMessageId,
        stopped: draft.stopped,
        sources: withoutPageText(draft.sources),
        stats: {
          steps: stepsInOrder(metrics.steps),
          ...timings,
          totalMs: msSince(metrics.startedAt),
          context,
        },
      }),
    cancelled: () => events.push("cancelled", {}),
    failed(error) {
      // The only record of why: the client is told the same thing whether the
      // provider failed, the call timed out or the turn couldn't be saved.
      const context = {
        conversationId: input.conversationId,
        model: input.settings.chosenModelId,
        // How much of a reply was lost with it.
        replyChars: entry.text.length,
        afterMs: msSince(metrics.startedAt),
      };
      const noRoom = error instanceof chat.NoRoomToReply;
      if (noRoom) log.warn("Chat turn had no room to reply", context);
      else log.error("Chat turn failed", error, context);
      events.push("error", {
        message: noRoom ? error.message : "Model response failed",
      });
    },
    close: () => {
      events.end();
      entry.remove();
      // For a page that was reloaded mid-reply: its stream is gone, and this
      // is how it hears the turn is saved.
      eventHub.send(input.userId, "replyFinished", {
        conversationId: input.conversationId,
      });
    },
  };
}

/* -------------------------------------------------------- asking the model */

/**
 * Asks the model, writing everything it does into the draft. While it
 * answers, it can act in Parley as the user through the routes agentTools
 * offers it, and leave some of that work going in the background.
 *
 * Returns the reply's text: whole, or what came before a stop, with the
 * draft marked as stopped. Null when it was stopped before anything came, as
 * there's nothing to save.
 */
async function askModel(
  input: TurnInput,
  plan: Plan,
  draft: Draft,
): Promise<string | null> {
  const { settings } = input;
  let content: string;
  try {
    content = await chat.complete(settings.chosenModelId, plan.prompt, {
      instructions: plan.instructions,
      maxOutputTokens: plan.maxOutputTokens,
      reasoningEffort: settings.reasoningEffort,
      // searchesWeb is the model taking tools at all (the web's are tools
      // too). Offered to one that takes none, they'd fail the turn.
      tools: plan.model?.searchesWeb
        ? agentTools.forTurn({
            user: { userId: input.userId, tier: input.tier },
            conversationId: input.conversationId,
            onCall: draft.toolCall,
            onAsyncStarted: draft.asyncStarted,
          })
        : undefined,
      ...(settings.webSearch
        ? {
            webSearch: true,
            onSource: draft.source,
            onUnreadPage: draft.unreadPage,
            onActivity: draft.activity,
          }
        : {}),
      onDelta: async (delta) => draft.write(delta),
      onReasoning: draft.think,
      onUsage: (usage) =>
        log.info("Chat turn usage", {
          conversationId: input.conversationId,
          model: settings.chosenModelId,
          imageCount: countImageInputs(plan.prompt),
          promptTokens: usage.inputTokens,
          cachedTokens: usage.inputTokensDetails.cachedTokens,
          cacheWriteTokens: usage.inputTokensDetails.cacheWriteTokens,
          completionTokens: usage.outputTokens,
          reasoningTokens: usage.outputTokensDetails.reasoningTokens,
          webSearches: usage.serverToolUseDetails?.webSearchRequests,
          webToolCalls: usage.serverToolUseDetails?.toolCallsExecuted,
          cost: usage.cost,
        }),
      sessionId: input.conversationId,
      signal: draft.entry.signal,
      tier: input.tier,
    });
  } catch (error) {
    if (!draft.entry.stopped) throw error;
    if (draft.entry.text.length === 0) return null;
    content = draft.entry.text;
    draft.stopped = true;
  }
  draft.modelFinished();
  return content;
}

/** The new chat's title, or its first words if the model can't give one. */
async function titleFor(input: TurnInput) {
  const fallback = input.content
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, FALLBACK_CONVERSATION_TITLE_CHARS);

  try {
    return (
      (await chat.generateTitle("conversation", input.content, {
        tier: input.tier,
      })) || fallback
    );
  } catch (error) {
    log.warn("Conversation title generation failed", {
      conversationId: input.conversationId,
      error: messageOf(error),
    });
    return fallback;
  }
}

/* ------------------------------------------------------------------ saving */

/**
 * Saves the turn in one transaction (both messages, the attachments' links,
 * the tools left working, the conversation's new head, and letting go of the
 * claim), then keeps its text for the next turn's history read. Returns the
 * new head.
 */
async function saveTurn(
  input: TurnInput,
  plan: Plan,
  draft: Draft,
  content: string,
  { lock, title }: { lock: TurnClaim; title: string | undefined },
) {
  const { userId, conversationId, settings } = input;
  const saved = await measureStep("persistAndUnclaimChatTurn", undefined, () =>
    data.messages.persistAndUnclaimChatTurn({
      userId,
      conversationId,
      content: input.content,
      attachmentIds: attachmentIds(input).all,
      chosenModelId: settings.chosenModelId,
      assistantContent: content,
      stopped: draft.stopped,
      sources: draft.sources,
      reasoning: draft.reasoning,
      conversationTitle: title,
      contextWindowMessageCount: countMessagesInContextWindow([
        content.length,
        plan.newTurnCharCount,
        ...plan.historyCharCounts,
      ]),
      claimToken: lock.token,
      ...(input.kind === "toolResult" ? { toolResult: input.answers } : {}),
      asyncCalls: draft.asyncCalls.map((call) => ({
        ...call,
        userId,
        conversationId,
        tier: input.tier,
        chosenModelId: settings.chosenModelId,
        reasoningEffort: settings.reasoningEffort ?? null,
        webSearch: settings.webSearch,
      })),
    }),
  );
  memory.historyText.rememberTurn(userId, conversationId, {
    userMessageId: saved.userMessageId,
    content: input.content,
    transcripts: plan.newTurnTranscripts,
    assistantMessageId: saved.assistantMessageId,
    assistantContent: content,
  });
  return saved.assistantMessageId;
}
