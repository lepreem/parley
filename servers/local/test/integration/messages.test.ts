import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/db", async () =>
  (await import("../helpers/inMemoryDb")).inMemoryDbModule(),
);

import { eq } from "drizzle-orm";
import {
  Attachments,
  AudioTranscriptionJobs,
  ChatMessageAttachmentLinks,
  ChatMessages,
  Conversations,
  TranscriptContents,
  db,
} from "../../src/db";
import { deleteAllRows } from "../helpers/inMemoryDb";
import { CLAIM_LEASE_MS } from "../../src/data/conversations.data";
import * as conversations from "../../src/data/conversations.data";
import * as messages from "../../src/data/messages.data";

const conversationId = randomUUID();

describe("message order", () => {
  beforeEach(async () => {
    await deleteAllRows(db);
    await db.insert(Conversations).values({ id: conversationId });
  });

  // A turn's two messages are written together and can share a timestamp.
  it("puts a turn's user message before its assistant message", async () => {
    const createdAt = new Date();
    // The assistant's is written first, so insertion order can't be what
    // decides.
    await db.insert(ChatMessages).values([
      {
        role: "assistant",
        content: "answer",
        conversationId,
        createdAt,
      },
      { role: "user", content: "question", conversationId, createdAt },
    ]);

    const oldestFirst = await messages.findConversationMessages(conversationId);
    expect(oldestFirst.map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);
  });
});

describe("findResumePoint", () => {
  const claimToken = randomUUID();
  const CLAUDE = "Claude Code";
  const CODEX = "Codex";
  const point = (at: string, program = CLAUDE) => ({ program, id: "s1", at });

  beforeEach(async () => {
    await deleteAllRows(db);
    await db.insert(Conversations).values({ id: conversationId });
  });

  /** A whole turn, claimed and saved as the controller does. */
  async function turn(
    content: string,
    session = point(content) as ReturnType<typeof point> | null,
    chosenModelId = "sonnet",
  ) {
    await db.update(Conversations).set({
      activeTurnClaimToken: claimToken,
      activeTurnClaimedAt: new Date(),
    });
    await conversations.markSessionMoved(conversationId, claimToken);
    const id = await messages.persistAndUnclaimChatTurn({
      conversationId,
      content,
      attachmentIds: [],
      chosenModelId,
      assistantContent: `re ${content}`,
      session,
      claimToken,
    });
    // Messages are ordered by the millisecond they were saved in.
    await new Promise((resolve) => setTimeout(resolve, 5));
    return id;
  }

  const userMessage = async (content: string) =>
    (await messages.findConversationMessages(conversationId)).find(
      (message) => message.content === content,
    )!.id;

  const missed = (content: string, model: string) => [
    {
      role: "user",
      content,
      chosenModelId: null,
      transcripts: [],
      imageUploadIds: [],
    },
    {
      role: "assistant",
      content: `re ${content}`,
      chosenModelId: model,
      transcripts: [],
      imageUploadIds: [],
    },
  ];

  it("finds nothing before the first reply", async () => {
    expect(await messages.findResumePoint(conversationId, CLAUDE)).toEqual({
      reply: null,
      missed: [],
    });
  });

  it("finds the last reply, where the session ends", async () => {
    await turn("one");
    await turn("two");

    expect(await messages.findResumePoint(conversationId, CLAUDE)).toEqual({
      reply: { session: point("two"), atHead: true },
      missed: [],
    });
  });

  it("isn't where the session ends once a run that's never saved has gone on", async () => {
    await turn("one");
    await db.update(Conversations).set({
      activeTurnClaimToken: claimToken,
      activeTurnClaimedAt: new Date(),
    });
    await conversations.markSessionMoved(conversationId, claimToken);

    expect(await messages.findResumePoint(conversationId, CLAUDE)).toEqual({
      reply: { session: point("one"), atHead: false },
      missed: [],
    });
  });

  it("leaves another turn's claim alone", async () => {
    await turn("one");
    await conversations.markSessionMoved(conversationId, randomUUID());

    expect(
      await messages.findResumePoint(conversationId, CLAUDE),
    ).toMatchObject({ reply: { atHead: true } });
  });

  it("finds the reply before an edited message, which the session goes past", async () => {
    await turn("one");
    await turn("two");
    await turn("three");

    expect(
      await messages.findResumePoint(
        conversationId,
        CLAUDE,
        await userMessage("two"),
      ),
    ).toEqual({ reply: { session: point("one"), atHead: false }, missed: [] });
    expect(
      await messages.findResumePoint(
        conversationId,
        CLAUDE,
        await userMessage("one"),
      ),
    ).toEqual({ reply: null, missed: [] });
  });

  it("hands a program the whole chat when it has never answered in it", async () => {
    await turn("one");
    await turn("two");

    expect(await messages.findResumePoint(conversationId, CODEX)).toEqual({
      reply: null,
      missed: [...missed("one", "sonnet"), ...missed("two", "sonnet")],
    });
  });

  it("goes back to a program's own reply, with what the other one said since", async () => {
    await turn("one");
    await turn("two", point("two", CODEX), "gpt-5.5");

    expect(await messages.findResumePoint(conversationId, CLAUDE)).toEqual({
      reply: { session: point("one"), atHead: false },
      missed: missed("two", "gpt-5.5"),
    });
  });

  it("stops what was missed at an edited message", async () => {
    await turn("one");
    await turn("two", point("two", CODEX), "gpt-5.5");
    await turn("three", point("three", CODEX), "gpt-5.5");

    expect(
      await messages.findResumePoint(
        conversationId,
        CLAUDE,
        await userMessage("three"),
      ),
    ).toEqual({
      reply: { session: point("one"), atHead: false },
      missed: missed("two", "gpt-5.5"),
    });
  });

  it("counts a reply whose session isn't known as missed", async () => {
    await turn("one", null);

    expect(await messages.findResumePoint(conversationId, CLAUDE)).toEqual({
      reply: null,
      missed: missed("one", "sonnet"),
    });
  });

  it("brings a message's transcripts and images along", async () => {
    await db.insert(Attachments).values([
      {
        attachmentId: "img",
        kind: "image",
        fileName: "shot.png",
        mimeType: "image/png",
        sizeBytes: 1,
      },
      {
        attachmentId: "aud",
        kind: "audio",
        fileName: "talk.mp3",
        sizeBytes: 1,
      },
    ]);
    await db.insert(AudioTranscriptionJobs).values({
      audioUploadId: "aud",
      status: "completed",
      source: "audio",
    } as typeof AudioTranscriptionJobs.$inferInsert);
    await db.insert(TranscriptContents).values({
      audioUploadId: "aud",
      content: "said things",
      segments: [],
      charCount: 11,
    } as typeof TranscriptContents.$inferInsert);
    await db.update(Conversations).set({
      activeTurnClaimToken: claimToken,
      activeTurnClaimedAt: new Date(),
    });
    await messages.persistAndUnclaimChatTurn({
      conversationId,
      content: "look",
      attachmentIds: ["img", "aud"],
      chosenModelId: "sonnet",
      assistantContent: "seen",
      session: point("one"),
      claimToken,
    });

    const [user] = (await messages.findResumePoint(conversationId, CODEX))
      .missed;
    expect(user).toMatchObject({
      imageUploadIds: [{ uploadId: "img", mimeType: "image/png" }],
      transcripts: [
        {
          content: "said things",
          label: { name: "talk.mp3", source: "audio", youtubeVideoId: null },
        },
      ],
    });
  });
});

describe("deleteMessage", () => {
  beforeEach(async () => {
    await deleteAllRows(db);
    await db.insert(Conversations).values({ id: conversationId });
  });

  /** A turn of two messages, a second apart from the turn before. */
  async function turn(index: number, imageUploadId?: string) {
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index));
    const [question, answer] = await db
      .insert(ChatMessages)
      .values([
        { role: "user", content: `q${index}`, conversationId, createdAt },
        { role: "assistant", content: `a${index}`, conversationId, createdAt },
      ])
      .returning({ id: ChatMessages.id });
    if (imageUploadId) {
      await db.insert(Attachments).values({
        attachmentId: imageUploadId,
        kind: "image",
        fileName: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 6,
      });
      await db.insert(ChatMessageAttachmentLinks).values({
        messageId: question!.id,
        attachmentId: imageUploadId,
        position: 0,
      });
    }
    await db
      .update(Conversations)
      .set({ lastMessageId: answer!.id })
      .where(eq(Conversations.id, conversationId));
    return { questionId: question!.id, answerId: answer!.id };
  }

  async function remainingContents() {
    const rows = await messages.findConversationMessages(conversationId);
    return rows.map((row) => row.content);
  }

  it("deletes the message and everything after it, moving the head back", async () => {
    const first = await turn(1);
    const second = await turn(2);
    const imageUploadId = randomUUID();
    const third = await turn(3, imageUploadId);

    const result = await messages.deleteMessage(
      conversationId,
      second.questionId,
      { claimToken: randomUUID() },
    );

    expect(result).toEqual({
      status: "deleted",
      ids: expect.arrayContaining([
        second.questionId,
        second.answerId,
        third.questionId,
        third.answerId,
      ]),
      imageUploadIds: [imageUploadId],
      lastMessageId: first.answerId,
    });
    expect(await remainingContents()).toEqual(["q1", "a1"]);
    expect(await db.select().from(Attachments)).toEqual([]);
    const [conversation] = await db.select().from(Conversations);
    expect(conversation?.lastMessageId).toBe(first.answerId);
  });

  it("refuses while a response owns the conversation", async () => {
    const first = await turn(1);
    await db
      .update(Conversations)
      .set({
        activeTurnClaimToken: randomUUID(),
        activeTurnClaimedAt: new Date(),
      })
      .where(eq(Conversations.id, conversationId));

    expect(
      await messages.deleteMessage(conversationId, first.questionId, {
        claimToken: randomUUID(),
      }),
    ).toEqual({ status: "active" });
    expect(await remainingContents()).toEqual(["q1", "a1"]);
  });

  it("deletes past a claim whose lease has run out", async () => {
    const first = await turn(1);
    await db
      .update(Conversations)
      .set({
        activeTurnClaimToken: randomUUID(),
        activeTurnClaimedAt: new Date(Date.now() - CLAIM_LEASE_MS - 1_000),
      })
      .where(eq(Conversations.id, conversationId));

    expect(
      await messages.deleteMessage(conversationId, first.questionId, {
        claimToken: randomUUID(),
      }),
    ).toMatchObject({ status: "deleted" });
  });

  it("deletes under the caller's own claim", async () => {
    const first = await turn(1);
    const claimToken = randomUUID();
    await db
      .update(Conversations)
      .set({
        activeTurnClaimToken: claimToken,
        activeTurnClaimedAt: new Date(),
      })
      .where(eq(Conversations.id, conversationId));

    expect(
      await messages.deleteMessage(conversationId, first.questionId, {
        claimToken,
      }),
    ).toMatchObject({ status: "deleted", lastMessageId: null });
  });

  it("refuses a message of another role than the one asked for", async () => {
    const first = await turn(1);

    expect(
      await messages.deleteMessage(conversationId, first.answerId, {
        claimToken: randomUUID(),
        onlyRole: "user",
      }),
    ).toEqual({ status: "wrong_role" });
    expect(await remainingContents()).toEqual(["q1", "a1"]);
  });

  it("finds nothing for a message in another conversation", async () => {
    const otherConversationId = randomUUID();
    await db.insert(Conversations).values({ id: otherConversationId });
    const first = await turn(1);

    expect(
      await messages.deleteMessage(otherConversationId, first.questionId, {
        claimToken: randomUUID(),
      }),
    ).toBeNull();
    expect(await remainingContents()).toEqual(["q1", "a1"]);
  });
});
