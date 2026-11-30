/**
 * A turn's reply, from when the response goes back: asking the model, saving
 * the turn, and the server-sent events the client reads meanwhile.
 *
 * The events: `delta` ({ delta }) per model chunk, `activity` ({ activity })
 * when it starts a search or opens a page, and `toolCall` ({ name }) as the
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
  completionTokenCeiling,
  countMessagesInContextWindow,
} from "./contextWindow";
import { countImageInputs } from "./prompt";
import type { PreparedTurn, TurnClaim, TurnRequest } from "./turn";

const log = logger.child({ component: "chat-turn" });

const FALLBACK_CONVERSATION_TITLE_CHARS = 80;

/**
 * The most of one page a reply keeps for the turns after it. The web tools
 * read at most 8,000 tokens of a page, about 32,000 characters, so this only
 * stops a page that came back longer than asked.
 */
const MAX_PAGE_CHARS = 40_000;

/**
 * Writes the reply into `reply`'s stream, saves the turn, and ends the stream
 * however it goes: `done` once it's saved, `cancelled` if it was stopped
 * before anything came, `error` if the model failed. Saving lets go of the
 * claim in the same transaction; any other ending lets go of it here.
 * Returns which of the three it was.
 */
export async function writeReply(
  request: TurnRequest,
  claim: TurnClaim,
  prepared: PreparedTurn,
  reply: Reply,
): Promise<"saved" | "cancelled" | "failed"> {
  try {
    // A conversation's first turn is named alongside its reply.
    const title =
      request.expectedLastMessageId === null
        ? titleForFirstTurn(request)
        : Promise.resolve(undefined);

    const answer = await askModel(request, prepared, reply);
    if (!answer) {
      await claim.release();
      reply.cancelled();
      return "cancelled";
    }

    const lastMessageId = await saveTurn(
      request,
      claim,
      prepared,
      answer,
      await title,
    );
    reply.done(
      {
        lastMessageId,
        stopped: answer.stopped,
        sources: withoutPageText(answer.sources),
      },
      prepared.contextStats,
    );
    return "saved";
  } catch (error) {
    await claim.release();
    reply.failed(error);
    return "failed";
  } finally {
    reply.close();
  }
}

/* -------------------------------------------------------------- the stream */

/** The reply's stream and its in-progress entry, as writeReply uses them. */
export type Reply = {
  /**
   * The reply while it's written, so a page reloaded midway can show it and
   * the stop button can reach it: its signal ends the model call.
   */
  entry: ReplyInProgressEntry;
  /** What the client hears while the model writes. */
  listeners: ReplyListeners;
  /** The stream, as the response to the request that asked for the reply. */
  respond: (c: Context) => Response;
  /** The turn is saved: its new head and what it found, with the turn's stats. */
  done: (
    answer: Omit<ReplyStreamEvents["done"], "stats">,
    context: TurnStats["context"],
  ) => void;
  /** Stopped before anything came, so nothing was saved. */
  cancelled: () => void;
  /** The model failed. */
  failed: (error: unknown) => void;
  /** Ends the stream and the entry, and tells the user's other pages. */
  close: () => void;
};

type ReplyListeners = {
  /** Each piece of the answer, as it comes. */
  onDelta: (delta: string) => void;
  /** The model has started a search or opened a page. */
  onActivity: (activity: ReplyActivity) => void;
  /** Each of Parley's own routes the model calls, as the call starts. */
  onToolCall: (name: string) => void;
  /** The model is done with a reply that will be saved, stopped or not. */
  onModelFinished: () => void;
};

/** When the model started, wrote its first token and finished, in ms after the request came in. */
type ModelTimings = Pick<
  TurnStats,
  "modelStartedAfterMs" | "firstTokenAfterMs" | "modelFinishedAfterMs"
>;

/**
 * Opens the reply's stream and its entry. The entry holds the user's message
 * too, which isn't saved until the turn is.
 *
 * A reply to a background tool's result has no request reading its stream,
 * so the user's pages are told it started: the entry may be on another
 * instance than the one their pages read.
 */
export function openReply(request: TurnRequest, metrics: TurnMetrics): Reply {
  const toolResultOf = request.toolResult?.toolName;
  const entry = memory.repliesInProgress.add(
    request.userId,
    request.conversationId,
    request.content,
    toolResultOf,
  );
  if (toolResultOf !== undefined) {
    eventHub.send(request.userId, "replyStarted", {
      conversationId: request.conversationId,
      toolResultOf,
    });
  }
  const sseEvents = new SSEEventQueue<ReplyStreamEvents>();

  const modelStartedAfterMs = msSince(metrics.startedAt);
  const timings: ModelTimings = {
    modelStartedAfterMs,
    firstTokenAfterMs: null,
    modelFinishedAfterMs: modelStartedAfterMs,
  };

  return {
    entry,
    listeners: {
      onDelta: (delta) => {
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
        sseEvents.push("delta", { delta });
      },
      onActivity: (activity) => sseEvents.push("activity", { activity }),
      onToolCall: (name) => sseEvents.push("toolCall", { name }),
      onModelFinished: () => {
        timings.modelFinishedAfterMs = msSince(metrics.startedAt);
      },
    },
    respond: (c) => sseEvents.respond(c),
    done: (answer, context) =>
      sseEvents.push("done", {
        ...answer,
        stats: {
          steps: stepsInOrder(metrics.steps),
          ...timings,
          totalMs: msSince(metrics.startedAt),
          context,
        },
      }),
    cancelled: () => sseEvents.push("cancelled", {}),
    failed: (error) =>
      sseEvents.push("error", {
        message:
          error instanceof chat.NoRoomToReply
            ? error.message
            : "Model response failed",
      }),
    close: () => {
      sseEvents.end();
      entry.remove();
      // For a page that was reloaded mid-reply: its stream is gone, and this
      // is how it hears the turn is saved.
      eventHub.send(request.userId, "replyFinished", {
        conversationId: request.conversationId,
      });
    },
  };
}

/* -------------------------------------------------------- asking the model */

/**
 * What the model wrote, the pages it found or read on the way, and the
 * tools it left working in the background.
 */
type Answer = {
  content: string;
  stopped: boolean;
  sources: StoredSource[];
  asyncCalls: agentTools.StartedAsyncCall[];
};

/**
 * The model's reply, streamed to the client as it comes. While it answers,
 * the model can act in Parley as the user through the routes agentTools
 * offers it.
 *
 * A reply stopped partway is what came before the stop, marked as stopped.
 * One stopped before anything came is null: there's nothing to save.
 */
async function askModel(
  request: TurnRequest,
  prepared: PreparedTurn,
  { entry, listeners }: Reply,
): Promise<Answer | null> {
  const sources: StoredSource[] = [];
  const asyncCalls: agentTools.StartedAsyncCall[] = [];
  let answer: Answer;
  try {
    const content = await chat.complete(
      request.chosenModelId,
      prepared.prompt,
      chatOptionsFor(request, prepared, {
        sources,
        asyncCalls,
        entry,
        listeners,
      }),
    );
    answer = { content, stopped: false, sources, asyncCalls };
  } catch (error) {
    if (!entry.stopped) throw error;
    if (entry.text.length === 0) return null;
    answer = { content: entry.text, stopped: true, sources, asyncCalls };
  }
  listeners.onModelFinished();
  return answer;
}

/**
 * How the model is asked: the turn's choices, Parley's own tools, and the
 * web's when the turn searches. Each page the model finds or reads goes in
 * `sources`, each tool it leaves working in `asyncCalls`, and every piece of
 * the reply to the listeners.
 */
function chatOptionsFor(
  request: TurnRequest,
  prepared: PreparedTurn,
  {
    sources,
    asyncCalls,
    entry,
    listeners,
  }: {
    sources: StoredSource[];
    asyncCalls: agentTools.StartedAsyncCall[];
    entry: Reply["entry"];
    listeners: Reply["listeners"];
  },
): Parameters<typeof chat.complete>[2] {
  return {
    instructions: prepared.instructions,
    maxOutputTokens: completionTokenCeiling(
      prepared.model,
      request.reasoningEffort,
    ),
    reasoningEffort: request.reasoningEffort,
    // searchesWeb is the model taking tools at all (the web's are tools too).
    // Offered to one that takes none, they'd fail the turn.
    tools: prepared.model?.searchesWeb
      ? agentTools.forTurn({
          user: { userId: request.userId, tier: request.tier },
          conversationId: request.conversationId,
          onCall: listeners.onToolCall,
          // A reply to a background tool's result doesn't start more, so a
          // chain of them stops at one.
          ...(request.toolResult
            ? {}
            : { onAsyncStarted: (call) => asyncCalls.push(call) }),
        })
      : undefined,
    ...(request.webSearch
      ? {
          webSearch: true,
          onSource: (url: unknown, title: unknown, content?: unknown) =>
            addSource(
              sources,
              url,
              title,
              typeof content === "string"
                ? content.slice(0, MAX_PAGE_CHARS)
                : undefined,
            ),
          onUnreadPage: (url: unknown, error: unknown) => {
            addUnreadPage(sources, url);
            // Only the site: the full address can say what someone is
            // asking about. Counted by site, this says what's worth
            // building for.
            log.info("Web page unread", {
              site:
                typeof url === "string" && URL.canParse(url)
                  ? new URL(url).hostname
                  : undefined,
              error,
            });
          },
          onActivity: listeners.onActivity,
        }
      : {}),
    onDelta: async (delta) => listeners.onDelta(delta),
    onUsage: (usage) =>
      log.info("Chat turn usage", {
        conversationId: request.conversationId,
        model: request.chosenModelId,
        imageCount: countImageInputs(prepared.prompt),
        promptTokens: usage.inputTokens,
        cachedTokens: usage.inputTokensDetails.cachedTokens,
        cacheWriteTokens: usage.inputTokensDetails.cacheWriteTokens,
        completionTokens: usage.outputTokens,
        reasoningTokens: usage.outputTokensDetails.reasoningTokens,
        webSearches: usage.serverToolUseDetails?.webSearchRequests,
        webToolCalls: usage.serverToolUseDetails?.toolCallsExecuted,
        cost: usage.cost,
      }),
    sessionId: request.conversationId,
    signal: entry.signal,
    tier: request.tier,
  };
}

/** The new chat's title, or its first words if the model can't give one. */
async function titleForFirstTurn(request: TurnRequest) {
  const { content, conversationId } = request;
  const fallback = content
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, FALLBACK_CONVERSATION_TITLE_CHARS);

  try {
    return (
      (await chat.generateTitle("conversation", content, {
        tier: request.tier,
      })) || fallback
    );
  } catch (error) {
    log.warn("Conversation title generation failed", {
      conversationId,
      error: messageOf(error),
    });
    return fallback;
  }
}

/* ------------------------------------------------------------------ saving */

/**
 * Saves both messages and lets go of the claim in one transaction, with the
 * tools the reply left working, then keeps their text for the next turn's
 * history read. Returns the conversation's new head.
 */
async function saveTurn(
  request: TurnRequest,
  claim: TurnClaim,
  prepared: PreparedTurn,
  answer: Answer,
  conversationTitle: string | undefined,
) {
  const saved = await measureStep("persistAndUnclaimChatTurn", undefined, () =>
    data.messages.persistAndUnclaimChatTurn({
      userId: request.userId,
      conversationId: request.conversationId,
      content: request.content,
      attachmentIds: request.attachmentIds,
      chosenModelId: request.chosenModelId,
      assistantContent: answer.content,
      stopped: answer.stopped,
      sources: answer.sources,
      conversationTitle,
      contextWindowMessageCount: countMessagesInContextWindow([
        answer.content.length,
        prepared.newTurnCharCount,
        ...prepared.historyCharCounts,
      ]),
      claimToken: claim.token,
      ...(request.toolResult ? { toolResult: request.toolResult } : {}),
      asyncCalls: answer.asyncCalls.map((call) => ({
        ...call,
        userId: request.userId,
        conversationId: request.conversationId,
        tier: request.tier,
        chosenModelId: request.chosenModelId,
        reasoningEffort: request.reasoningEffort ?? null,
        webSearch: request.webSearch,
      })),
    }),
  );
  // Work quick enough to finish while the model was still writing said so
  // before its call was saved, to nobody: it's checked again now.
  for (const call of answer.asyncCalls) {
    agentTools.workMayBeDone(call.kind, call.resourceId, request.userId);
  }
  memory.historyText.rememberTurn(request.userId, request.conversationId, {
    userMessageId: saved.userMessageId,
    content: request.content,
    transcripts: prepared.newTurnTranscripts,
    assistantMessageId: saved.assistantMessageId,
    assistantContent: answer.content,
  });
  return saved.assistantMessageId;
}
