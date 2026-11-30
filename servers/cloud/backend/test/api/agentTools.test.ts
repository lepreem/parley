import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockFindUserConversations,
  mockRenameConversation,
  mockMoveConversation,
  mockFindUserProjects,
  mockCreateProject,
  mockFindYoutubeTranscript,
  mockCreateAudioJob,
  mockPublish,
} = vi.hoisted(() => ({
  mockFindYoutubeTranscript: vi.fn(),
  mockCreateAudioJob: vi.fn(),
  mockPublish: vi.fn(),
  mockFindUserConversations: vi.fn(),
  mockRenameConversation: vi.fn(),
  mockMoveConversation: vi.fn(),
  mockFindUserProjects: vi.fn(),
  mockCreateProject: vi.fn(),
}));

vi.mock("../../src/db", async () => ({
  db: {},
  ...(await import("../helpers/dbTableStubs")).tableStubs,
}));

vi.mock("../../src/data/conversations.data", async (importActual) => ({
  ...(await importActual<typeof import("../../src/data/conversations.data")>()),
  findUserConversations: mockFindUserConversations,
  renameConversation: mockRenameConversation,
  moveConversation: mockMoveConversation,
}));

vi.mock("../../src/data/projects.data", async (importActual) => ({
  ...(await importActual<typeof import("../../src/data/projects.data")>()),
  findUserProjects: mockFindUserProjects,
  createProject: mockCreateProject,
}));

vi.mock("../../src/data/transcripts.data", async (importActual) => ({
  ...(await importActual<typeof import("../../src/data/transcripts.data")>()),
  findYoutubeTranscript: mockFindYoutubeTranscript,
}));

vi.mock("../../src/data/jobs.data", async (importActual) => ({
  ...(await importActual<typeof import("../../src/data/jobs.data")>()),
  createAudioJob: mockCreateAudioJob,
  // The person has no copy of the video yet.
  findOwnYoutubeJob: vi.fn(async () => null),
}));

vi.mock("../../src/message-queue/rabbitmq", () => ({
  publish: mockPublish,
  broadcast: vi.fn(async () => {}),
}));

import { createApp } from "../../src/app";
import * as agentTools from "../../src/agentTools";
import { resetRateLimits } from "../../src/memory/rateLimitCounts";

const userId = "user_01OWNER";
const conversationId = "550e8400-e29b-41d4-a716-446655440000";
const projectId = "550e8400-e29b-41d4-a716-446655440001";
const at = new Date("2026-11-20T00:00:00.000Z");
const conversationRow = {
  id: conversationId,
  title: "Trips",
  createdAt: at,
  updatedAt: at,
  lastMessageId: null,
  activeTurnClaimToken: null,
  projectId: null,
};

const onCall = vi.fn();

const onAsyncStarted = vi.fn();

/**
 * The tools of a turn answered for `tier`, on a freshly built app; with
 * `async`, for a turn that saves the background calls it makes.
 */
async function toolsFor(tier: "free" | "guest", { async = false } = {}) {
  await createApp();
  return agentTools.forTurn({
    user: { userId, tier },
    conversationId,
    onCall,
    ...(async ? { onAsyncStarted } : {}),
  });
}

const parsed = (output: string) =>
  JSON.parse(output) as { status: number; body: Record<string, unknown> };

describe("agent tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimits();
  });

  it("describes each marked route by what its validators take", async () => {
    const { definitions, instructions } = await toolsFor("free");

    expect(instructions).toContain(conversationId);

    expect(definitions.map((definition) => definition.name).sort()).toEqual([
      "create_project",
      "list_chats",
      "list_projects",
      "move_chat_to_project",
      "rename_chat",
    ]);
    const rename = definitions.find((d) => d.name === "rename_chat");
    expect(rename?.parameters).toMatchObject({
      type: "object",
      properties: {
        conversationId: { type: "string", format: "uuid" },
        conversationTitle: { type: "string", minLength: 1 },
      },
      required: ["conversationId", "conversationTitle"],
    });
  });

  it("doesn't offer a guest the project tools", async () => {
    const { definitions, run } = await toolsFor("guest");

    expect(definitions.map((definition) => definition.name).sort()).toEqual([
      "list_chats",
      "rename_chat",
    ]);
    // Named anyway, it's no tool of theirs.
    const output = parsed(await run("create_project", '{"name":"Course"}'));
    expect(output.status).toBe(404);
    expect(mockCreateProject).not.toHaveBeenCalled();
    expect(onCall).not.toHaveBeenCalled();
  });

  it("runs a call through the route, as the user whose turn it is", async () => {
    mockRenameConversation.mockResolvedValue({
      ...conversationRow,
      title: "Holidays",
    });
    const { run } = await toolsFor("free");

    const output = parsed(
      await run(
        "rename_chat",
        JSON.stringify({ conversationId, conversationTitle: " Holidays " }),
      ),
    );

    expect(output).toMatchObject({
      status: 200,
      body: { id: conversationId, title: "Holidays" },
    });
    expect(onCall).toHaveBeenCalledWith("rename_chat");
    // Trimmed by the route's own schema, as a request from the browser is.
    expect(mockRenameConversation).toHaveBeenCalledWith(
      userId,
      conversationId,
      "Holidays",
    );
  });

  it("acts for the turn's user, whatever user the model names", async () => {
    mockFindUserConversations.mockResolvedValue([conversationRow]);
    const { run } = await toolsFor("free");

    await run("list_chats", JSON.stringify({ userId: "user_01SOMEONE_ELSE" }));

    expect(mockFindUserConversations).toHaveBeenCalledWith(userId);
  });

  it("hands the model the route's refusal, to read and act on", async () => {
    mockMoveConversation.mockResolvedValue(undefined);
    const { run } = await toolsFor("free");

    const notFound = parsed(
      await run(
        "move_chat_to_project",
        JSON.stringify({ conversationId, projectId }),
      ),
    );
    const invalid = parsed(
      await run(
        "rename_chat",
        JSON.stringify({ conversationId, conversationTitle: "" }),
      ),
    );

    expect(notFound).toEqual({
      status: 404,
      body: { message: "Conversation not found" },
    });
    expect(invalid).toEqual({
      status: 400,
      body: { message: "Title must not be empty" },
    });
  });

  it("answers a call it can't make without reaching the route", async () => {
    const { run } = await toolsFor("free");

    expect(parsed(await run("rename_chat", "{not json")).status).toBe(400);
    expect(
      parsed(await run("rename_chat", '{"conversationTitle":"x"}')).body,
    ).toEqual({ message: "conversationId is required" });
    expect(mockRenameConversation).not.toHaveBeenCalled();
  });

  it("leaves a request from outside to sign in, whatever it sends", async () => {
    const app = await createApp();

    const response = await app.request(
      "http://localhost/conversations",
      { headers: { "x-agent-call-user": userId } },
      // What @hono/node-server hands the app for a request off the network.
      { incoming: {}, outgoing: {}, agentCallUser: { userId, tier: "free" } },
    );

    expect(response.status).toBe(401);
    expect(mockFindUserConversations).not.toHaveBeenCalled();
  });

  describe("a tool whose work goes on in the background", () => {
    const youtubeUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

    beforeEach(() => {
      mockFindYoutubeTranscript.mockResolvedValue(null);
      mockCreateAudioJob.mockResolvedValue(undefined);
      mockPublish.mockResolvedValue(undefined);
    });

    it("is offered only to a turn that can save the call", async () => {
      const names = async (async: boolean) =>
        (await toolsFor("free", { async })).definitions.map((d) => d.name);

      expect(await names(false)).not.toContain("add_youtube_transcript");
      expect(await names(true)).toContain("add_youtube_transcript");
    });

    it("tells the turn the work started, and the model the result comes later", async () => {
      const { run } = await toolsFor("free", { async: true });

      const output = await run(
        "add_youtube_transcript",
        JSON.stringify({ youtubeUrl, useCaptionsIfAvailable: true }),
      );

      const [answer, note] = output.split("\n");
      const { status, body } = parsed(answer!);
      expect(status).toBe(200);
      expect(note).toMatch(/new message in this chat/);
      expect(onAsyncStarted).toHaveBeenCalledWith({
        toolName: "add_youtube_transcript",
        kind: "audioJob",
        resourceId: body.audioUploadId,
      });
      expect(mockPublish).toHaveBeenCalledWith(
        "yt_fetch_captions_single_consumer",
        expect.objectContaining({ audioUploadId: body.audioUploadId }),
      );
    });

    it("starts nothing when the route turns the call away", async () => {
      const { run } = await toolsFor("free", { async: true });

      const output = await run(
        "add_youtube_transcript",
        JSON.stringify({ youtubeUrl, useCaptionsIfAvailable: false }),
      );

      expect(parsed(output).status).toBe(400);
      expect(onAsyncStarted).not.toHaveBeenCalled();
      expect(mockCreateAudioJob).not.toHaveBeenCalled();
    });
  });
});
