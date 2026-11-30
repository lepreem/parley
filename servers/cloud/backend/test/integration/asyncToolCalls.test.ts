import { sql } from "drizzle-orm";
import type { Sql } from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { exportSchemaSql } from "../helpers/schemaSql";

const testState = vi.hoisted(() => ({
  databaseUrl: process.env.ATTACHMENT_TEST_DATABASE_URL,
  schemaName: `async_tool_calls_test_${Date.now()}`,
  client: null as Sql | null,
}));

vi.mock("../../src/db", async () => {
  const postgres = (await import("postgres")).default;
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const schema = await import("../../src/db/schema");
  const client = postgres(
    testState.databaseUrl ?? "postgres://localhost/unused",
    {
      max: 5,
      connection: { search_path: testState.schemaName },
      onnotice: () => {},
    },
  );
  testState.client = client;
  return { ...schema, db: drizzle(client, { schema }) };
});

import { AsyncToolCalls, ChatMessages, db, users } from "../../src/db";
import * as asyncToolCalls from "../../src/data/asyncToolCalls.data";
import * as conversationsData from "../../src/data/conversations.data";
import * as messagesData from "../../src/data/messages.data";

const userId = "async-owner";
const otherUserId = "async-stranger";
const audioUploadId = "850e8400-e29b-41d4-a716-446655440333";

/** A chat with one turn whose reply left a captions fetch going. */
async function chatWithStartedCall() {
  const chat = await conversationsData.createConversation(userId);
  const claimToken = await conversationsData.claimConversationTurn(
    userId,
    chat!.id,
    null,
  );
  const saved = await messagesData.persistAndUnclaimChatTurn({
    userId,
    conversationId: chat!.id,
    content: "Summarise this video",
    attachmentIds: [],
    chosenModelId: "openai/gpt-4o-mini",
    assistantContent: "I'll get back to you.",
    contextWindowMessageCount: 2,
    claimToken: claimToken!,
    asyncCalls: [
      {
        userId,
        conversationId: chat!.id,
        toolName: "add_youtube_transcript",
        kind: "audioJob",
        resourceId: audioUploadId,
        tier: "free",
        chosenModelId: "openai/gpt-4o-mini",
        reasoningEffort: null,
        webSearch: false,
      },
    ],
  });
  const [call] = await db.select().from(AsyncToolCalls);
  return { chat: chat!, saved, call: call! };
}

// ATTACHMENT_TEST_DATABASE_URL enables these tests; each run creates and drops its own schema.
describe.skipIf(!testState.databaseUrl)(
  "background tool calls, in PostgreSQL",
  () => {
    beforeAll(async () => {
      await db.execute(sql.raw(`create schema "${testState.schemaName}"`));
      const schemaSql = exportSchemaSql().replaceAll(
        '"public"',
        `"${testState.schemaName}"`,
      );
      await testState.client!.unsafe(schemaSql);
    });

    afterAll(async () => {
      await db.execute(
        sql.raw(`drop schema "${testState.schemaName}" cascade`),
      );
      await testState.client!.end();
    });

    beforeEach(async () => {
      await db.execute(sql`truncate ${users} cascade`);
      await db.insert(users).values([{ id: userId }, { id: otherUserId }]);
    });

    it("saves a reply's call pending, on that reply", async () => {
      const { saved, call } = await chatWithStartedCall();

      expect(call).toMatchObject({
        messageId: saved.assistantMessageId,
        status: "pending",
        attempts: 0,
      });
    });

    it("marks a call ready once, and only for its owner", async () => {
      const { call } = await chatWithStartedCall();

      expect(
        await asyncToolCalls.markReady("audioJob", audioUploadId, otherUserId),
      ).toEqual([]);
      expect(
        await asyncToolCalls.markReady("audioJob", audioUploadId, userId),
      ).toEqual([call.id]);
      expect(
        await asyncToolCalls.markReady("audioJob", audioUploadId, userId),
      ).toEqual([]);
    });

    it("lists the work pending calls wait on, for the sweep", async () => {
      await chatWithStartedCall();

      expect(await asyncToolCalls.findPending()).toEqual([
        { kind: "audioJob", resourceId: audioUploadId, userId },
      ]);
    });

    it("hands a ready call to one instance at a time", async () => {
      const { call } = await chatWithStartedCall();
      await asyncToolCalls.markReady("audioJob", audioUploadId, userId);

      expect(await asyncToolCalls.findResumable()).toEqual([call.id]);
      const claims = await Promise.all([
        asyncToolCalls.claimForResume(call.id),
        asyncToolCalls.claimForResume(call.id),
      ]);
      expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
      expect(claims.find((claim) => claim)?.attempts).toBe(1);
      expect(await asyncToolCalls.findResumable()).toEqual([]);
    });

    it("doesn't count a try that found the chat busy", async () => {
      const { call } = await chatWithStartedCall();
      await asyncToolCalls.markReady("audioJob", audioUploadId, userId);

      for (let i = 0; i < 5; i++) {
        await asyncToolCalls.claimForResume(call.id);
        await asyncToolCalls.releaseResume(call.id, { attempted: false });
      }

      const [row] = await db.select().from(AsyncToolCalls);
      expect(row).toMatchObject({ status: "ready", attempts: 0 });
    });

    it("gives up after three tries that failed", async () => {
      const { call } = await chatWithStartedCall();
      await asyncToolCalls.markReady("audioJob", audioUploadId, userId);

      const statuses = [];
      for (let i = 0; i < 3; i++) {
        await asyncToolCalls.claimForResume(call.id);
        await asyncToolCalls.releaseResume(call.id, { attempted: true });
        const [row] = await db.select().from(AsyncToolCalls);
        statuses.push(row!.status);
      }

      expect(statuses).toEqual(["ready", "ready", "failed"]);
      expect(await asyncToolCalls.claimForResume(call.id)).toBeNull();
    });

    it("marks the call resumed in the turn that answers it", async () => {
      const { chat, saved, call } = await chatWithStartedCall();
      await asyncToolCalls.markReady("audioJob", audioUploadId, userId);
      await asyncToolCalls.claimForResume(call.id);

      const claimToken = await conversationsData.claimConversationTurn(
        userId,
        chat.id,
        saved.assistantMessageId,
      );
      const answered = await messagesData.persistAndUnclaimChatTurn({
        userId,
        conversationId: chat.id,
        content: "[From Parley, not the user] The transcript is ready.",
        attachmentIds: [],
        chosenModelId: "openai/gpt-4o-mini",
        assistantContent: "It's about commitment.",
        contextWindowMessageCount: 4,
        claimToken: claimToken!,
        toolResult: {
          toolName: "add_youtube_transcript",
          asyncToolCallId: call.id,
        },
      });

      const [row] = await db.select().from(AsyncToolCalls);
      expect(row?.status).toBe("resumed");
      const messages = await messagesData.findConversationMessages(chat.id);
      expect(
        messages.find((message) => message.id === answered.userMessageId)
          ?.toolResultOf,
      ).toBe("add_youtube_transcript");
    });

    it("goes with the reply that made it", async () => {
      const { saved } = await chatWithStartedCall();
      await db
        .delete(ChatMessages)
        .where(sql`${ChatMessages.id} = ${saved.assistantMessageId}`);

      expect(await db.select().from(AsyncToolCalls)).toEqual([]);
    });

    it("refuses a change to what the call is", async () => {
      const { call } = await chatWithStartedCall();

      await expect(
        db
          .update(AsyncToolCalls)
          .set({ toolName: "something_else" })
          .where(sql`${AsyncToolCalls.id} = ${call.id}`),
      ).rejects.toThrow();
    });
  },
);
