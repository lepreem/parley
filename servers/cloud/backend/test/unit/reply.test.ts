import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const { mockComplete, mockLogError, mockLogWarn } = vi.hoisted(() => ({
  mockComplete: vi.fn(),
  mockLogError: vi.fn(),
  mockLogWarn: vi.fn(),
}));

vi.mock("../../src/db", async () => ({
  db: {},
  ...(await import("../helpers/dbTableStubs")).tableStubs,
}));

vi.mock("../../src/ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/ai")>();
  return { ...actual, chat: { ...actual.chat, complete: mockComplete } };
});

vi.mock("../../src/sse/hub", () => ({ eventHub: { send: vi.fn() } }));

vi.mock("@parley/server-kit/runtime/logger", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@parley/server-kit/runtime/logger")>();
  const logger: typeof actual.logger = {
    ...actual.logger,
    error: mockLogError,
    warn: mockLogWarn,
    child: () => logger,
  };
  return { ...actual, logger };
});

import { chat } from "../../src/ai";
import type { Plan } from "../../src/chat/plan";
import { openReply, writeReply } from "../../src/chat/reply";
import type { TurnClaim, TurnInput } from "../../src/chat/turn";

const input: TurnInput = {
  kind: "message",
  userId: "user_01",
  tier: "free",
  conversationId: "11111111-1111-4111-8111-111111111111",
  content: "A question nobody else should read in the logs",
  attachments: [],
  settings: {
    chosenModelId: "provider/model",
    reasoningEffort: undefined,
    webSearch: false,
  },
  // Not a new chat, so no title is asked for.
  head: "22222222-2222-4222-8222-222222222222",
};

const plan = { prompt: [], contextStats: {} } as unknown as Plan;

const release = vi.fn(async () => {});
const claim = { token: "claim-token", release } as unknown as TurnClaim;

/** Answers one turn and returns everything its stream sent. */
async function reply() {
  const app = new Hono();
  app.post("/", (c) => {
    const opened = openReply(input, {
      log: { info: vi.fn() },
      startedAt: performance.now(),
      steps: [],
    });
    void writeReply(input, plan, claim, opened);
    return opened.respond(c);
  });
  return (await app.request("http://localhost/", { method: "POST" })).text();
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("a turn that fails", () => {
  it("logs why, with the conversation and model, though the client is told only that it failed", async () => {
    const failure = new Error("provider exploded");
    mockComplete.mockRejectedValueOnce(failure);

    const body = await reply();

    expect(body).toContain("event: error");
    expect(body).toContain("Model response failed");
    expect(body).not.toContain("provider exploded");
    expect(mockLogError).toHaveBeenCalledWith(
      "Chat turn failed",
      failure,
      expect.objectContaining({
        conversationId: input.conversationId,
        model: input.settings.chosenModelId,
        replyChars: 0,
        afterMs: expect.any(Number),
      }),
    );
  });

  it("logs how much of a reply was lost with it", async () => {
    mockComplete.mockImplementationOnce(async (_model, _prompt, options) => {
      await options.onDelta("Half an ans");
      throw new Error("provider exploded");
    });

    await reply();

    expect(mockLogError).toHaveBeenCalledWith(
      "Chat turn failed",
      expect.any(Error),
      expect.objectContaining({ replyChars: 11 }),
    );
  });

  it("keeps what was asked out of the log", async () => {
    mockComplete.mockRejectedValueOnce(new Error("provider exploded"));

    await reply();

    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain(
      input.content,
    );
  });

  // Expected, and the client is told what happened: not an error.
  it("logs a reply the model had no room for as a warning", async () => {
    mockComplete.mockRejectedValueOnce(new chat.NoRoomToReply());

    const body = await reply();

    expect(body).toContain("used up its token limit");
    expect(mockLogError).not.toHaveBeenCalled();
    expect(mockLogWarn).toHaveBeenCalledWith(
      "Chat turn had no room to reply",
      expect.objectContaining({ conversationId: input.conversationId }),
    );
  });

  it("lets go of the turn's claim", async () => {
    mockComplete.mockRejectedValueOnce(new Error("provider exploded"));

    await reply();

    expect(release).toHaveBeenCalledTimes(1);
  });
});
