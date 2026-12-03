import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockFindOwnedConversation,
  mockClaimConversationTurn,
  mockUnclaimConversationTurn,
  mockFindContextHistory,
  mockPersistAndUnclaimChatTurn,
  mockFindTranscripts,
  mockFindAudioJob,
  mockCreateAudioJob,
  mockFindYoutubeTranscript,
  mockFindChatModel,
  mockComplete,
  mockOffersModelTo,
  mockClaimAttachments,
  mockUnclaimAttachments,
  mockClaimForResume,
  mockReleaseResume,
  mockMarkReady,
  mockPublish,
  mockBroadcast,
} = vi.hoisted(() => ({
  mockFindOwnedConversation: vi.fn(),
  mockClaimConversationTurn: vi.fn(),
  mockUnclaimConversationTurn: vi.fn(),
  mockFindContextHistory: vi.fn(),
  mockPersistAndUnclaimChatTurn: vi.fn(),
  mockFindTranscripts: vi.fn(),
  mockFindAudioJob: vi.fn(),
  mockCreateAudioJob: vi.fn(),
  mockFindYoutubeTranscript: vi.fn(),
  mockFindChatModel: vi.fn(),
  mockComplete: vi.fn(),
  mockOffersModelTo: vi.fn(),
  mockClaimAttachments: vi.fn(),
  mockUnclaimAttachments: vi.fn(),
  mockClaimForResume: vi.fn(),
  mockReleaseResume: vi.fn(),
  mockMarkReady: vi.fn(),
  mockPublish: vi.fn(),
  mockBroadcast: vi.fn(),
}));

vi.mock("../../src/db", async () => ({
  db: {},
  ...(await import("../helpers/dbTableStubs")).tableStubs,
}));

vi.mock("../../src/data/conversations.data", async (importActual) => ({
  ...(await importActual<typeof import("../../src/data/conversations.data")>()),
  findOwnedConversation: mockFindOwnedConversation,
  claimConversationTurn: mockClaimConversationTurn,
  unclaimConversationTurn: mockUnclaimConversationTurn,
}));

vi.mock("../../src/data/messages.data", async (importActual) => ({
  ...(await importActual<typeof import("../../src/data/messages.data")>()),
  findContextHistory: mockFindContextHistory,
  persistAndUnclaimChatTurn: mockPersistAndUnclaimChatTurn,
}));

vi.mock("../../src/data/attachments.data", async (importActual) => ({
  ...(await importActual<typeof import("../../src/data/attachments.data")>()),
  claimAttachments: mockClaimAttachments,
  unclaimAttachments: mockUnclaimAttachments,
}));

vi.mock("../../src/data/transcripts.data", async (importActual) => ({
  ...(await importActual<typeof import("../../src/data/transcripts.data")>()),
  findTranscripts: mockFindTranscripts,
  findYoutubeTranscript: mockFindYoutubeTranscript,
}));

vi.mock("../../src/data/jobs.data", async (importActual) => ({
  ...(await importActual<typeof import("../../src/data/jobs.data")>()),
  findAudioJob: mockFindAudioJob,
  createAudioJob: mockCreateAudioJob,
  // The person has no copy of the video yet.
  findOwnYoutubeJob: vi.fn(async () => null),
}));

vi.mock("../../src/data/projects.data", async (importActual) => ({
  ...(await importActual<typeof import("../../src/data/projects.data")>()),
  findConversationInstructions: vi.fn(async () => ""),
}));

vi.mock("../../src/data/asyncToolCalls.data", async (importActual) => ({
  ...(await importActual<
    typeof import("../../src/data/asyncToolCalls.data")
  >()),
  claimForResume: mockClaimForResume,
  releaseResume: mockReleaseResume,
  markReady: mockMarkReady,
}));

vi.mock("../../src/ai/chat", async (importActual) => ({
  ...(await importActual<typeof import("../../src/ai/chat")>()),
  findModel: mockFindChatModel,
  complete: mockComplete,
  generateTitle: vi.fn(async () => "A title"),
  offersModelTo: mockOffersModelTo,
}));

vi.mock("../../src/message-queue/rabbitmq", () => ({
  publish: mockPublish,
  broadcast: mockBroadcast,
}));

import { createApp } from "../../src/app";
import * as agentTools from "../../src/agentTools";
import * as turns from "../../src/chat/turn";
import { resetHistoryTextCache } from "../../src/memory/historyText";
import { resetRateLimits } from "../../src/memory/rateLimitCounts";
import { authedHeaders } from "../helpers/session";

const userId = "user_01OWNER";
const conversationId = "550e8400-e29b-41d4-a716-446655440000";
const replyId = "750e8400-e29b-41d4-a716-446655440222";
const audioUploadId = "850e8400-e29b-41d4-a716-446655440333";
const asyncToolCallId = "950e8400-e29b-41d4-a716-446655440444";
const modelId = "openai/gpt-4o-mini";
const youtubeUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const at = new Date("2026-11-29T00:00:00.000Z");

const conversation = {
  id: conversationId,
  title: "A chat",
  createdAt: at,
  updatedAt: at,
  lastMessageId: replyId,
  activeTurnClaimToken: null,
  projectId: null,
};

/** The call as its row stands once this instance has claimed it. */
const claimedCall = {
  id: asyncToolCallId,
  userId,
  conversationId,
  messageId: replyId,
  toolName: "add_youtube_transcript",
  kind: "audioJob",
  resourceId: audioUploadId,
  tier: "free",
  chosenModelId: modelId,
  reasoningEffort: null,
  webSearch: false,
  status: "resuming",
  attempts: 1,
  resumeClaimedAt: at,
  createdAt: at,
};

/** Every event sent to the user's pages, by name. */
const sentEvents = () =>
  mockBroadcast.mock.calls.map(
    ([message]) => (message as { event: string }).event,
  );

beforeEach(async () => {
  vi.clearAllMocks();
  resetRateLimits();
  resetHistoryTextCache();
  mockFindOwnedConversation.mockResolvedValue(conversation);
  mockClaimConversationTurn.mockImplementation(
    (_userId, _conversationId, _lastMessageId, claimToken) =>
      Promise.resolve(claimToken),
  );
  mockUnclaimConversationTurn.mockResolvedValue(undefined);
  mockClaimAttachments.mockResolvedValue(true);
  mockUnclaimAttachments.mockResolvedValue(undefined);
  mockFindContextHistory.mockResolvedValue([]);
  mockFindTranscripts.mockResolvedValue(new Map());
  mockPersistAndUnclaimChatTurn.mockResolvedValue({
    userMessageId: "650e8400-e29b-41d4-a716-446655440111",
    assistantMessageId: replyId,
  });
  mockFindChatModel.mockResolvedValue({
    id: modelId,
    name: "Test model",
    contextTokens: null,
    acceptsImages: false,
    searchesWeb: true,
    released: null,
    aliases: [],
    replacedBy: null,
    retires: null,
  });
  mockOffersModelTo.mockResolvedValue(true);
  mockFindYoutubeTranscript.mockResolvedValue(null);
  mockCreateAudioJob.mockResolvedValue(undefined);
  mockReleaseResume.mockResolvedValue(undefined);
  mockPublish.mockResolvedValue(undefined);
  mockBroadcast.mockResolvedValue(undefined);
  // Installs the tools and the sources of their work.
  await createApp();
});

describe("a reply that leaves a tool working", () => {
  it("is saved with the call, and the work is checked once it is", async () => {
    mockComplete.mockImplementation(
      async (
        _model: string,
        _prompt: unknown,
        options: { tools: { run: (name: string, args: string) => unknown } },
      ) => {
        await options.tools.run(
          "add_youtube_transcript",
          JSON.stringify({ youtubeUrl, useCaptionsIfAvailable: true }),
        );
        return "I'll get back to you once the transcript is in.";
      },
    );

    const res = await (
      await createApp()
    ).request(`http://localhost/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: {
        ...(await authedHeaders(userId)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messageContent: `Summarise ${youtubeUrl}`,
        chosenModelId: modelId,
        lastMessageId: replyId,
        attachments: [],
      }),
    });
    expect(res.status).toBe(200);
    await res.text();

    await vi.waitFor(() =>
      expect(mockPersistAndUnclaimChatTurn).toHaveBeenCalled(),
    );
    const [saved] = mockPersistAndUnclaimChatTurn.mock.calls[0] as [
      { asyncCalls: { resourceId: string }[]; toolResult?: unknown },
    ];
    expect(saved.toolResult).toBeUndefined();
    expect(saved.asyncCalls).toEqual([
      expect.objectContaining({
        userId,
        conversationId,
        toolName: "add_youtube_transcript",
        kind: "audioJob",
        chosenModelId: modelId,
        tier: "free",
      }),
    ]);
    const startedId = saved.asyncCalls[0]!.resourceId;
    expect(mockPublish).toHaveBeenCalledWith("resume_agent_tool_calls", {
      kind: "audioJob",
      resourceId: startedId,
      userId,
    });
  });
});

describe("news that work is done", () => {
  it("marks its calls ready only if the work really is over", async () => {
    mockMarkReady.mockResolvedValue([asyncToolCallId]);
    const work = { kind: "audioJob", resourceId: audioUploadId, userId };

    mockFindAudioJob.mockResolvedValueOnce({ status: "processing" });
    expect(await agentTools.readyCalls(work)).toEqual([]);
    expect(mockMarkReady).not.toHaveBeenCalled();

    mockFindAudioJob.mockResolvedValueOnce({ status: "completed" });
    expect(await agentTools.readyCalls(work)).toEqual([asyncToolCallId]);
    expect(mockMarkReady).toHaveBeenCalledWith(
      "audioJob",
      audioUploadId,
      userId,
    );
  });
});

describe("answering a background tool's result", () => {
  beforeEach(() => {
    mockClaimForResume.mockResolvedValue(claimedCall);
    mockFindAudioJob.mockResolvedValue({ status: "completed", error: null });
    mockFindTranscripts.mockResolvedValue(
      new Map([
        [
          audioUploadId,
          {
            content: "Never gonna give you up.",
            label: {
              name: "Rick Astley Song",
              source: "youtube" as const,
              youtubeVideoId: "dQw4w9WgXcQ",
            },
          },
        ],
      ]),
    );
    mockComplete.mockResolvedValue("It's a song about commitment.");
  });

  it("asks the model again with the result, as a message of Parley's", async () => {
    await turns.resumeCalls([asyncToolCallId]);

    const [, prompt, options] = mockComplete.mock.calls[0] as [
      string,
      { role: string; content: unknown }[],
      { tools?: { definitions: { name: string }[] } },
    ];
    const last = JSON.stringify(prompt.at(-1));
    expect(last).toContain("From Parley, not the user");
    expect(last).toContain("Never gonna give you up.");
    expect(last).toContain('name=\\"Rick Astley Song\\"');
    // No limit on chains: a reply to a result can start more work.
    expect(options.tools?.definitions.map((d) => d.name)).toContain(
      "add_youtube_transcript",
    );

    expect(mockClaimAttachments).toHaveBeenCalledWith(
      userId,
      [audioUploadId],
      expect.any(String),
    );
    expect(mockPersistAndUnclaimChatTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        toolResult: { toolName: "add_youtube_transcript", asyncToolCallId },
        attachmentIds: [audioUploadId],
        assistantContent: "It's a song about commitment.",
        asyncCalls: [],
      }),
    );
    // Saving marked it resumed; it isn't handed back.
    expect(mockReleaseResume).not.toHaveBeenCalled();
    expect(sentEvents()).toEqual(
      expect.arrayContaining(["replyStarted", "replyFinished"]),
    );
  });

  it("tells the model when the work failed", async () => {
    mockFindAudioJob.mockResolvedValue({
      status: "failed",
      error: "This video has no captions.",
    });

    await turns.resumeCalls([asyncToolCallId]);

    const [, prompt] = mockComplete.mock.calls[0] as [string, unknown[]];
    expect(JSON.stringify(prompt.at(-1))).toContain(
      "This video has no captions.",
    );
    expect(mockClaimAttachments).toHaveBeenCalledWith(
      userId,
      [],
      expect.any(String),
    );
  });

  it("hands the call back, uncounted, while the chat is busy", async () => {
    mockClaimConversationTurn.mockResolvedValue(null);

    await turns.resumeCalls([asyncToolCallId]);

    expect(mockClaimConversationTurn).toHaveBeenCalledTimes(3);
    expect(mockComplete).not.toHaveBeenCalled();
    expect(mockReleaseResume).toHaveBeenCalledWith(asyncToolCallId, {
      attempted: false,
    });
  });

  it("hands the call back, counted, when the model fails", async () => {
    mockComplete.mockRejectedValue(new Error("model down"));

    await turns.resumeCalls([asyncToolCallId]);

    expect(mockPersistAndUnclaimChatTurn).not.toHaveBeenCalled();
    expect(mockReleaseResume).toHaveBeenCalledWith(asyncToolCallId, {
      attempted: true,
    });
  });

  it("does nothing with a call another instance has", async () => {
    mockClaimForResume.mockResolvedValue(null);

    await turns.resumeCalls([asyncToolCallId]);

    expect(mockFindOwnedConversation).not.toHaveBeenCalled();
    expect(mockComplete).not.toHaveBeenCalled();
    expect(mockReleaseResume).not.toHaveBeenCalled();
  });
});
