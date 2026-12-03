import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const { mockAnswerTurn, mockLogError, mockLogWarn } = vi.hoisted(() => ({
  mockAnswerTurn: vi.fn(),
  mockLogError: vi.fn(),
  mockLogWarn: vi.fn(),
}));

vi.mock("../../src/db", async () => ({
  db: {},
  ...(await import("../helpers/dbTableStubs")).tableStubs,
}));

vi.mock("../../src/chat/turn", () => ({
  answerTurn: mockAnswerTurn,
  TurnRejected: class TurnRejected extends Error {},
}));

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

import { NoRoomToReply } from "../../src/ai";
import { streamTurn } from "../../src/chat/replyStream";
import type { PreparedTurn, TurnRequest } from "../../src/chat/turn";
import type { TurnClaim } from "../../src/chat/turnClaim";

const request = {
  userId: "user_01",
  conversationId: "11111111-1111-4111-8111-111111111111",
  content: "A question nobody else should read in the logs",
  chosenModelId: "provider/model",
} as TurnRequest;

const release = vi.fn(async () => {});
const claim = { token: "claim-token", release } as unknown as TurnClaim;

/** Answers one turn and returns everything its stream sent. */
async function reply() {
  const app = new Hono();
  app.post("/", (c) =>
    streamTurn(
      c,
      request,
      { log: { info: vi.fn() }, startedAt: performance.now(), steps: [] },
      claim,
      async () => ({ contextStats: {} }) as PreparedTurn,
    ),
  );
  return (await app.request("http://localhost/", { method: "POST" })).text();
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("a turn that fails", () => {
  it("logs why, with the conversation and model, though the client is told only that it failed", async () => {
    const failure = new Error("provider exploded");
    mockAnswerTurn.mockRejectedValueOnce(failure);

    const body = await reply();

    expect(body).toContain("event: error");
    expect(body).toContain("Model response failed");
    expect(body).not.toContain("provider exploded");
    expect(mockLogError).toHaveBeenCalledWith(
      "Chat turn failed",
      failure,
      expect.objectContaining({
        conversationId: request.conversationId,
        model: request.chosenModelId,
        replyChars: 0,
        afterMs: expect.any(Number),
      }),
    );
  });

  it("logs how much of a reply was lost with it", async () => {
    mockAnswerTurn.mockImplementationOnce(
      async (_request, _claim, _prepared, entry) => {
        entry.append("Half an ans");
        throw new Error("database unavailable");
      },
    );

    await reply();

    expect(mockLogError).toHaveBeenCalledWith(
      "Chat turn failed",
      expect.any(Error),
      expect.objectContaining({ replyChars: 11 }),
    );
  });

  it("keeps what was asked out of the log", async () => {
    mockAnswerTurn.mockRejectedValueOnce(new Error("provider exploded"));

    await reply();

    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain(
      request.content,
    );
  });

  // Expected, and the client is told what happened: not an error.
  it("logs a reply the model had no room for as a warning", async () => {
    mockAnswerTurn.mockRejectedValueOnce(new NoRoomToReply());

    const body = await reply();

    expect(body).toContain("used up its token limit");
    expect(mockLogError).not.toHaveBeenCalled();
    expect(mockLogWarn).toHaveBeenCalledWith(
      "Chat turn had no room to reply",
      expect.objectContaining({ conversationId: request.conversationId }),
    );
  });

  it("lets go of the turn's claim", async () => {
    mockAnswerTurn.mockRejectedValueOnce(new Error("provider exploded"));

    await reply();

    expect(release).toHaveBeenCalledTimes(1);
  });
});
