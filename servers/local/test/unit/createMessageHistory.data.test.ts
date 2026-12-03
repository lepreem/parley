import { beforeEach, describe, expect, it, vi } from "vitest";
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";

const { mockAll } = vi.hoisted(() => ({ mockAll: vi.fn() }));

vi.mock("../../core/db", async () => ({
  db: { all: mockAll },
  ...(await import("../../core/db/schema")),
}));

vi.mock("../../core/data/images.data", () => ({
  deleteUnlinkedUnreservedImageAttachments: vi.fn(),
}));

import * as messages from "../../core/data/messages.data";
import { TRANSCRIPT_BLOCK_FIXED_CHARS } from "@parley/server-kit/transcription/promptBlock";

const createdAt = new Date("2026-08-31T00:00:00.000Z");

function historyRow(
  partial: Partial<{
    currentTurnContextCharCount: number;
    currentTranscriptCount: number;
    messageId: string | null;
    role: "user" | "assistant" | null;
    content: string | null;
    createdAt: number | null;
    attachmentId: string | null;
    attachmentKind: "image" | "audio" | null;
    attachmentMimeType: string | null;
    transcriptContent: string | null;
    transcriptCharCount: number | null;
    fileName: string | null;
    transcriptSource: "audio" | "video" | "youtube" | null;
    youtubeVideoId: string | null;
  }> = {},
) {
  return {
    currentTurnContextCharCount: 10,
    currentTranscriptCount: 1,
    messageId: "message-1",
    role: "user" as const,
    content: "Question",
    createdAt: createdAt.getTime(),
    attachmentId: null,
    attachmentKind: null,
    attachmentMimeType: null,
    transcriptContent: null,
    transcriptCharCount: null,
    fileName: null,
    transcriptSource: null,
    youtubeVideoId: null,
    ...partial,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

/** What the transcript named talk.mp3 adds besides its text. */
const transcriptOverhead = TRANSCRIPT_BLOCK_FIXED_CHARS + "talk.mp3".length;

describe("findCreateMessageHistory", () => {
  it("admits history before resolving its image slots", async () => {
    mockAll.mockResolvedValueOnce([
      historyRow({
        messageId: "message-2",
        role: "assistant",
        content: "Answer",
      }),
      historyRow({
        attachmentId: "audio-1",
        attachmentKind: "audio",
        transcriptContent: "Transcript",
        transcriptCharCount: 10,
        fileName: "talk.mp3",
        transcriptSource: "audio",
      }),
      historyRow({
        attachmentId: "image-1",
        attachmentKind: "image",
        attachmentMimeType: "image/png",
      }),
      historyRow({
        messageId: "message-0",
        content: "Older",
        attachmentId: "image-2",
        attachmentKind: "image",
      }),
    ]);

    await expect(
      messages.findCreateMessageHistory({
        conversationId: "conversation-1",
        newMessageContentCharCount: 8,
        newTranscriptUploadIds: ["current-audio"],
        // The current turn, both messages, and the transcript's tags and name.
        maximumContextCharCount: 34 + transcriptOverhead,
        maximumMessageCount: 49,
        maximumImageCount: 1,
      }),
    ).resolves.toEqual([
      {
        id: "message-2",
        role: "assistant",
        content: "Answer",
        createdAt,
        transcripts: [],
        images: [],
        contextCharCount: 6,
      },
      {
        id: "message-1",
        role: "user",
        content: "Question",
        createdAt,
        transcripts: [
          {
            content: "Transcript",
            label: { name: "talk.mp3", source: "audio", youtubeVideoId: null },
          },
        ],
        images: [{ imageUploadId: "image-1", mimeType: "image/png" }],
        contextCharCount: 18 + transcriptOverhead,
      },
    ]);
    expect(mockAll).toHaveBeenCalledOnce();
    const query = mockAll.mock.calls[0][0];
    const compiledQuery = new SQLiteAsyncDialect().sqlToQuery(query);
    expect(compiledQuery.sql).toContain("context_window_message_count");
    expect(compiledQuery.sql).toContain("current_turn as");
    expect(compiledQuery.sql).toContain("recent_messages as");
    expect(compiledQuery.sql).not.toContain("admitted_messages");
  });
});
