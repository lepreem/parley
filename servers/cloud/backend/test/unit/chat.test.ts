import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CACHE_KEYS } from "../../src/memory/modelLists";
import { CLAIM_LEASE_MS } from "../../src/data/conversations.data";

const { mockGetOrSetCache, mockModelsList, mockResponsesSend, sentWithKeys } =
  vi.hoisted(() => ({
    mockGetOrSetCache: vi.fn(),
    mockModelsList: vi.fn(),
    mockResponsesSend: vi.fn(),
    /** The API key of the client each chat request went through. */
    sentWithKeys: [] as string[],
  }));

vi.mock("../../src/memory/modelLists", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/memory/modelLists")>()),
  getOrSet: mockGetOrSetCache,
}));

/** Caching itself is covered in modelLists.test.ts; here the fetch always runs. */
const runFetch = <T>(_name: unknown, fetch: () => Promise<T>) => fetch();

vi.mock("@openrouter/sdk", () => ({
  OpenRouter: class {
    constructor(private readonly options: { apiKey: string }) {}
    models = { list: mockModelsList };
    beta = {
      responses: {
        send: (...args: unknown[]) => {
          sentWithKeys.push(this.options.apiKey);
          return mockResponsesSend(...args);
        },
      },
    };
  },
}));

import * as chat from "../../src/ai/chat";
import { buildUserTurn, NoRoomToReply } from "../../src/ai/chat";

const MODEL_ID = "openai/gpt-4o-mini";

/** A whole response, as a call that doesn't stream gets it. */
const responseOf = (text: string) => ({
  output: [{ type: "message", content: [{ type: "output_text", text }] }],
});

const textDelta = (delta: string) => ({
  type: "response.output_text.delta",
  delta,
});

// How the app describes the OpenRouter model below: only what it uses.
const sampleModel = {
  id: MODEL_ID,
  name: "GPT-4o Mini",
  provider: "OpenAI",
  contextTokens: 128000,
  maxOutputTokens: null,
  acceptsImages: true,
  released: "2024-07-18",
  aliases: [],
  replacedBy: null,
  retires: null,
  pricing: { inputPerMillionTokens: 0.15, outputPerMillionTokens: 0.6 },
  reasoning: null,
  searchesWeb: false,
  asksPermission: false,
};

const openRouterListModel = {
  id: MODEL_ID,
  name: "GPT-4o Mini",
  description: "Fast chat model",
  created: 1721260800,
  contextLength: 128000,
  knowledgeCutoff: null,
  topProvider: { contextLength: 128000, isModerated: true },
  pricing: { prompt: "0.00000015", completion: "0.0000006" },
  supportedParameters: ["temperature", "max_tokens"],
  architecture: {
    outputModalities: ["text"],
    inputModalities: ["text", "image"],
    modality: "text",
  },
};

describe("listChatModels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The fixtures are from 2024; the catalog leaves out models a year old.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2024-08-01"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("serves the catalog through its cache entry", async () => {
    mockGetOrSetCache.mockResolvedValueOnce([sampleModel]);

    expect(await chat.listModels()).toEqual([sampleModel]);
    expect(mockGetOrSetCache).toHaveBeenCalledWith(
      CACHE_KEYS.openRouterModels,
      expect.any(Function),
      { serveStale: true },
    );
    expect(mockModelsList).not.toHaveBeenCalled();
  });

  it("describes what OpenRouter lists in the app's own terms", async () => {
    mockGetOrSetCache.mockImplementationOnce(runFetch);
    mockModelsList.mockResolvedValueOnce({
      result: {
        data: [
          openRouterListModel,
          {
            ...openRouterListModel,
            id: "vendor/text-only",
            name: "Text only",
            contextLength: null,
            architecture: {
              ...openRouterListModel.architecture,
              inputModalities: ["text"],
            },
          },
          // A router: what it charges depends on the model it picks.
          {
            ...openRouterListModel,
            id: "openrouter/auto",
            name: "Auto Router",
            pricing: { prompt: "-1", completion: "-1" },
          },
        ],
      },
    });

    expect(await chat.listModels()).toEqual([
      sampleModel,
      {
        id: "vendor/text-only",
        name: "Text only",
        provider: "Vendor",
        contextTokens: null,
        maxOutputTokens: null,
        acceptsImages: false,
        released: "2024-07-18",
        aliases: [],
        replacedBy: null,
        retires: null,
        pricing: { inputPerMillionTokens: 0.15, outputPerMillionTokens: 0.6 },
        reasoning: null,
        searchesWeb: false,
        asksPermission: false,
      },
      {
        id: "openrouter/auto",
        name: "Auto Router",
        provider: "Openrouter",
        contextTokens: 128000,
        maxOutputTokens: null,
        acceptsImages: true,
        released: "2024-07-18",
        aliases: [],
        replacedBy: null,
        retires: null,
        pricing: null,
        reasoning: null,
        searchesWeb: false,
        asksPermission: false,
      },
    ]);
    // Only text-output models are relevant here; transcription is Deepgram's.
    expect(mockModelsList).toHaveBeenCalledWith({ outputModalities: "text" });
  });
});

describe("listGuestModels", () => {
  const priced = (id: string, input: number, output: number) => ({
    ...sampleModel,
    id,
    pricing: { inputPerMillionTokens: input, outputPerMillionTokens: output },
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("offers what costs no more than $0.10/$0.50, for input and output both", async () => {
    mockGetOrSetCache.mockResolvedValue([
      priced("at-ceiling/model", 0.1, 0.5),
      priced("cheap/model", 0.05, 0.2),
      priced("free/model:free", 0, 0),
      priced("dear-input/model", 0.15, 0.4),
      priced("dear-output/model", 0.05, 0.6),
      { ...sampleModel, id: "openrouter/auto", pricing: null },
    ]);

    expect(
      (await chat.listModelsFor("guest")).map((model) => model.id),
    ).toEqual(["at-ceiling/model", "cheap/model", "free/model:free"]);
    expect(await chat.offersModelTo("guest", "cheap/model")).toBe(true);
    expect(await chat.offersModelTo("guest", "dear-output/model")).toBe(false);
    expect(await chat.offersModelTo("free", "dear-output/model")).toBe(true);
  });
});

describe("findChatModel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetOrSetCache.mockResolvedValue([sampleModel]);
  });

  it("finds a listed model by id", async () => {
    expect(await chat.findModel(MODEL_ID)).toEqual(sampleModel);
  });

  it("finds nothing for an id that isn't listed", async () => {
    expect(await chat.findModel("unknown/model")).toBeUndefined();
  });
});

describe("buildUserTurn", () => {
  it("keeps a turn without images a plain string", () => {
    expect(buildUserTurn("Hi there")).toEqual({
      role: "user",
      content: "Hi there",
    });
  });

  it("puts the text first, then one part per image", () => {
    expect(
      buildUserTurn("What is this?", ["https://bucket.test/a.png"]),
    ).toEqual({
      role: "user",
      content: [
        { type: "input_text", text: "What is this?" },
        {
          type: "input_image",
          detail: "auto",
          imageUrl: "https://bucket.test/a.png",
        },
      ],
    });
  });
});

describe("chatAI", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sentWithKeys.length = 0;
  });

  it("bills a guest's call to the guest key, and anyone else's to the main one", async () => {
    mockResponsesSend.mockResolvedValue(responseOf("hi"));

    await chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
      tier: "guest",
    });
    await chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
      tier: "free",
    });
    await chat.generateTitle("conversation", "yo", { tier: "guest" });

    expect(sentWithKeys).toEqual([
      process.env.OPENROUTER_GUEST_API_KEY,
      process.env.OPENROUTER_API_KEY,
      process.env.OPENROUTER_GUEST_API_KEY,
    ]);
  });

  it("offers the web tools, within their limits, only when asked", async () => {
    mockResponsesSend.mockResolvedValue((async function* () {})());

    await chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
      tier: "free",
      onDelta: () => {},
    });
    await chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
      tier: "free",
      onDelta: () => {},
      webSearch: true,
      onSource: () => {},
    });

    const requestOf = (call: number) =>
      (mockResponsesSend.mock.calls[call]?.[0] as { responsesRequest: object })
        .responsesRequest;
    expect(requestOf(0)).toMatchObject({
      tools: undefined,
      instructions: undefined,
    });
    expect(requestOf(1)).toMatchObject({
      tools: [
        {
          type: "openrouter:web_search",
          parameters: {
            engine: "exa",
            maxUses: 3,
            maxResults: 3,
            maxTotalResults: 9,
          },
        },
        {
          type: "openrouter:web_fetch",
          parameters: { engine: "exa", maxUses: 5, maxContentTokens: 8_000 },
        },
      ],
      instructions: expect.stringContaining("say so plainly"),
    });
  });

  it("routes for low latency and pins the session for prompt-cache hits", async () => {
    mockResponsesSend.mockResolvedValueOnce(responseOf("hi"));

    const result = await chat.complete(
      MODEL_ID,
      [{ role: "user", content: "yo" }],
      {
        maxOutputTokens: 100,
        sessionId: "conversation-1",
        tier: "free",
      },
    );

    expect(result).toBe("hi");
    expect(mockResponsesSend).toHaveBeenCalledWith(
      {
        responsesRequest: expect.objectContaining({
          model: MODEL_ID,
          maxOutputTokens: 100,
          provider: { sort: "latency" },
          sessionId: "conversation-1",
        }),
      },
      { signal: expect.any(AbortSignal) },
    );
  });

  it("asks every model to cache the prompt", async () => {
    mockResponsesSend.mockResolvedValue(responseOf("hi"));
    const turn: chat.ChatTurn[] = [{ role: "user", content: "yo" }];

    await chat.complete("~anthropic/claude-sonnet-latest", turn, {
      tier: "free",
    });
    await chat.complete(MODEL_ID, turn, { tier: "free" });

    const sent = mockResponsesSend.mock.calls.map(
      ([{ responsesRequest }]) => responsesRequest.cacheControl,
    );
    expect(sent).toEqual([{ type: "ephemeral" }, { type: "ephemeral" }]);
  });

  it("reports the usage that ends a stream", async () => {
    const usage = {
      inputTokens: 3_000,
      outputTokens: 20,
      inputTokensDetails: { cachedTokens: 2_900 },
    };
    mockResponsesSend.mockResolvedValueOnce(
      (async function* () {
        yield textDelta("hi");
        yield { type: "response.completed", response: { usage } };
      })(),
    );
    const onUsage = vi.fn();

    const reply = await chat.complete(
      MODEL_ID,
      [{ role: "user", content: "yo" }],
      { onDelta: () => {}, onUsage, tier: "free" },
    );

    expect(reply).toBe("hi");
    expect(onUsage).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledWith(usage);
  });

  it("passes on the model's thinking, a break between its parts, apart from the reply", async () => {
    mockResponsesSend.mockResolvedValueOnce(
      (async function* () {
        yield {
          type: "response.reasoning_summary_text.delta",
          delta: "**Plan**",
        };
        yield {
          type: "response.reasoning_summary_text.delta",
          delta: " first",
        };
        yield { type: "response.reasoning_summary_text.done", text: "" };
        yield { type: "response.reasoning_text.delta", delta: "then this" };
        yield { type: "response.reasoning_text.delta", delta: "" };
        yield textDelta("answer");
      })(),
    );
    const onReasoning = vi.fn();
    const onDelta = vi.fn();

    const reply = await chat.complete(
      MODEL_ID,
      [{ role: "user", content: "yo" }],
      { onDelta, onReasoning, tier: "free" },
    );

    expect(reply).toBe("answer");
    expect(onReasoning.mock.calls).toEqual([
      ["**Plan**"],
      [" first"],
      ["\n\nthen this"],
    ]);
    expect(onDelta.mock.calls).toEqual([["answer"]]);
  });

  it("breaks between the thinking of one round and the next", async () => {
    mockResponsesSend
      .mockResolvedValueOnce(
        (async function* () {
          yield { type: "response.reasoning_text.delta", delta: "Rename it." };
          yield {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              id: "item-1",
              callId: "call-1",
              name: "rename",
              arguments: "{}",
            },
          };
        })(),
      )
      .mockResolvedValueOnce(
        (async function* () {
          yield { type: "response.reasoning_text.delta", delta: "Done." };
          yield textDelta("Renamed.");
        })(),
      );
    const onReasoning = vi.fn();

    await chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
      onDelta: () => {},
      onReasoning,
      tools: {
        definitions: [],
        instructions: "",
        run: async () => "ok",
      },
      tier: "free",
    });

    expect(onReasoning.mock.calls).toEqual([["Rename it."], ["\n\nDone."]]);
  });

  it("asks for a summary of the thinking when an effort is set, but not for none", async () => {
    const summaryOf = async (reasoningEffort: "high" | "none") => {
      mockResponsesSend.mockResolvedValueOnce(
        (async function* () {
          yield textDelta("hi");
        })(),
      );
      await chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
        onDelta: () => {},
        onReasoning: () => {},
        reasoningEffort,
        tier: "free",
      });
      return mockResponsesSend.mock.lastCall?.[0].responsesRequest.reasoning;
    };

    expect(await summaryOf("high")).toEqual({
      effort: "high",
      summary: "auto",
    });
    expect(await summaryOf("none")).toEqual({ effort: "none" });
  });

  it("names the pages behind a reply, and the ones it couldn't read", async () => {
    mockResponsesSend.mockResolvedValueOnce(
      (async function* () {
        yield {
          type: "response.output_item.done",
          item: {
            type: "openrouter:web_fetch",
            status: "incomplete",
            url: "https://blocked.test/thread",
            error: "No content",
          },
        };
        yield {
          type: "response.output_item.done",
          item: {
            type: "openrouter:web_fetch",
            status: "completed",
            url: "https://read.test/page",
            title: "A page it read",
            content: "What it says",
          },
        };
        yield {
          type: "response.output_item.done",
          item: { type: "openrouter:web_search", status: "completed" },
        };
        yield textDelta("hi");
        yield {
          type: "response.output_item.done",
          item: {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "hi",
                annotations: [
                  {
                    type: "file_citation",
                    fileId: "f",
                    filename: "f",
                    index: 0,
                  },
                  {
                    type: "url_citation",
                    url: "https://found.test/page",
                    title: "A page a search found",
                  },
                ],
              },
            ],
          },
        };
      })(),
    );
    const onSource = vi.fn();
    const onUnreadPage = vi.fn();

    await chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
      tier: "free",
      onDelta: () => {},
      webSearch: true,
      onSource,
      onUnreadPage,
    });

    expect(onSource.mock.calls).toEqual([
      ["https://read.test/page", "A page it read", "What it says"],
      ["https://found.test/page", "A page a search found"],
    ]);
    expect(onUnreadPage.mock.calls).toEqual([
      ["https://blocked.test/thread", "No content"],
    ]);
  });

  it("says when the model starts a search or opens a page", async () => {
    mockResponsesSend.mockResolvedValueOnce(
      (async function* () {
        yield {
          type: "response.output_item.added",
          item: { type: "openrouter:web_search", status: "in_progress" },
        };
        yield {
          type: "response.output_item.added",
          item: { type: "openrouter:web_fetch", status: "in_progress" },
        };
        yield {
          type: "response.output_item.added",
          item: { type: "message", content: [], status: "in_progress" },
        };
        yield textDelta("hi");
      })(),
    );
    const onActivity = vi.fn();

    await chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
      onDelta: () => {},
      webSearch: true,
      onActivity,
      tier: "free",
    });

    expect(onActivity.mock.calls).toEqual([["searching"], ["reading"]]);
  });

  it.each([
    ["response.failed", { response: { error: { message: "It broke" } } }],
    ["error", { message: "It broke" }],
  ])("fails the reply on a %s event", async (type, event) => {
    mockResponsesSend.mockResolvedValueOnce(
      (async function* () {
        yield textDelta("part");
        yield { type, ...event };
      })(),
    );

    await expect(
      chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
        tier: "free",
        onDelta: () => {},
      }),
    ).rejects.toThrow("It broke");
  });
});

describe("chatAI with Parley's own tools", () => {
  beforeEach(() => vi.clearAllMocks());

  const functionCall = (callId: string, name: string, args: object) => ({
    type: "response.output_item.done",
    item: {
      type: "function_call",
      id: `fc_${callId}`,
      callId,
      name,
      arguments: JSON.stringify(args),
    },
  });
  const tools = (run: (name: string, args: string) => Promise<string>) => ({
    instructions: "You can act in Parley.",
    definitions: [
      {
        name: "rename_chat",
        description: "Rename a chat.",
        parameters: { type: "object", properties: {}, required: [] },
      },
    ],
    run: vi.fn(run),
  });

  it("runs each call, then goes back to the model with what it answered", async () => {
    mockResponsesSend
      .mockResolvedValueOnce(
        (async function* () {
          yield textDelta("On it.");
          yield {
            type: "response.output_item.done",
            item: {
              type: "message",
              content: [{ type: "output_text", text: "On it." }],
            },
          };
          yield functionCall("call_1", "rename_chat", { title: "Trips" });
        })(),
      )
      .mockResolvedValueOnce(
        (async function* () {
          yield textDelta("Renamed it to Trips.");
        })(),
      );
    const turnTools = tools(async () => '{"status":200}');
    const deltas: string[] = [];

    const reply = await chat.complete(
      MODEL_ID,
      [{ role: "user", content: "call this chat Trips" }],
      {
        tier: "free",
        onDelta: (delta) => void deltas.push(delta),
        instructions: "Answer in French.",
        tools: turnTools,
      },
    );

    expect(reply).toBe("On it.\n\nRenamed it to Trips.");
    expect(deltas.join("")).toBe(reply);
    expect(turnTools.run).toHaveBeenCalledWith(
      "rename_chat",
      '{"title":"Trips"}',
      expect.any(AbortSignal),
    );

    const requestOf = (call: number) =>
      (
        mockResponsesSend.mock.calls[call]?.[0] as {
          responsesRequest: {
            instructions: string;
            tools: unknown[];
            input: unknown[];
          };
        }
      ).responsesRequest;
    // The caller's, then the tools'.
    expect(requestOf(0).instructions).toBe(
      "Answer in French.\n\nYou can act in Parley.",
    );
    expect(requestOf(0).tools).toEqual([
      expect.objectContaining({ type: "function", name: "rename_chat" }),
    ]);
    expect(requestOf(1).input).toEqual([
      { role: "user", content: "call this chat Trips" },
      { role: "assistant", content: "On it." },
      {
        type: "function_call",
        id: "fc_call_1",
        callId: "call_1",
        name: "rename_chat",
        arguments: '{"title":"Trips"}',
      },
      {
        type: "function_call_output",
        callId: "call_1",
        output: '{"status":200}',
      },
    ]);
  });

  it("runs a round's calls in the order the model made them", async () => {
    mockResponsesSend
      .mockResolvedValueOnce(
        (async function* () {
          yield functionCall("a", "create_project", {});
          yield functionCall("b", "move_chat_to_project", {});
        })(),
      )
      .mockResolvedValueOnce(
        (async function* () {
          yield textDelta("Done.");
        })(),
      );
    const order: string[] = [];
    const turnTools = tools(async (name) => {
      order.push(`start ${name}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(`end ${name}`);
      return "{}";
    });

    await chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
      tier: "free",
      onDelta: () => {},
      tools: turnTools,
    });

    expect(order).toEqual([
      "start create_project",
      "end create_project",
      "start move_chat_to_project",
      "end move_chat_to_project",
    ]);
  });

  it("goes back to the model for as long as it calls tools", async () => {
    const callRounds = 20;
    let sent = 0;
    mockResponsesSend.mockImplementation(async () => {
      sent += 1;
      const round = sent;
      return (async function* () {
        if (round <= callRounds) {
          yield functionCall(`call_${round}`, "rename_chat", {});
        } else {
          yield textDelta("Done at last.");
        }
      })();
    });

    const reply = await chat.complete(
      MODEL_ID,
      [{ role: "user", content: "yo" }],
      {
        tier: "free",
        onDelta: () => {},
        tools: tools(async () => "{}"),
      },
    );

    expect(reply).toBe("Done at last.");
    expect(mockResponsesSend).toHaveBeenCalledTimes(callRounds + 1);
  });

  it("stops a model that keeps calling tools when the reply is stopped", async () => {
    const stop = new AbortController();
    let calls = 0;
    mockResponsesSend.mockImplementation(async () =>
      (async function* () {
        yield functionCall("again", "rename_chat", {});
      })(),
    );

    await expect(
      chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
        tier: "free",
        onDelta: () => {},
        signal: stop.signal,
        tools: tools(async () => {
          calls += 1;
          if (calls === 5) stop.abort();
          return "{}";
        }),
      }),
    ).rejects.toThrow();
    expect(calls).toBe(5);
  });

  it("offers no tools to a call that doesn't stream, such as a title's", async () => {
    mockResponsesSend.mockResolvedValue(responseOf("A title"));

    await chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
      tier: "free",
      tools: tools(async () => "{}"),
    });

    expect(
      (mockResponsesSend.mock.calls[0]?.[0] as { responsesRequest: object })
        .responsesRequest,
    ).toMatchObject({ tools: undefined, instructions: undefined });
  });
});

type SendOptions = { signal: AbortSignal };

/**
 * Waits `milliseconds` (forever when omitted), rejecting with the abort reason
 * once `signal` aborts: how the real SDK's request behaves, and its stream
 * too until the request is garbage collected. After that the stream ignores
 * the signal, which `deafStream` below stands in for.
 */
function abortableWait(signal: AbortSignal, milliseconds?: number) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer =
      milliseconds === undefined
        ? undefined
        : setTimeout(resolve, milliseconds);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/** A send() that streams each chunk after its delay, then stalls (or ends, with `end`), like a provider sending only keep-alives. */
function streamingSend(
  chunks: { afterMs: number; content: string }[],
  { end = false } = {},
) {
  return async (_request: unknown, { signal }: SendOptions) =>
    (async function* () {
      for (const chunk of chunks) {
        await abortableWait(signal, chunk.afterMs);
        yield textDelta(chunk.content);
      }
      if (!end) await abortableWait(signal);
    })();
}

const timedOut = (message: string) =>
  expect.objectContaining({ name: "TimeoutError", message });

function track(promise: Promise<unknown>) {
  const outcome: { settled: boolean; value?: unknown } = { settled: false };
  promise.then(
    (value) => Object.assign(outcome, { settled: true, value }),
    (error) => Object.assign(outcome, { settled: true, value: error }),
  );
  return outcome;
}

describe("chatAI timeouts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const TOTAL_TIMEOUT_MS = 8 * 60_000;
  const FIRST_TOKEN_TIMEOUT_MS = 6 * 60_000;
  const BETWEEN_CHUNKS_TIMEOUT_MS = 30_000;
  const TITLE_TIMEOUT_MS = 15_000;

  const streamChat = () =>
    chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
      tier: "free",
      onDelta: () => {},
    });

  it("gives up when the stream goes quiet after the first token", async () => {
    mockResponsesSend.mockImplementationOnce(
      streamingSend([{ afterMs: 1_000, content: "hello" }]),
    );
    const outcome = track(streamChat());

    await vi.advanceTimersByTimeAsync(1_000 + BETWEEN_CHUNKS_TIMEOUT_MS - 1);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.value).toEqual(timedOut("No progress for 30000 ms"));
  });

  it("waits longer for the first token than between chunks", async () => {
    mockResponsesSend.mockImplementationOnce(streamingSend([]));
    const outcome = track(streamChat());

    await vi.advanceTimersByTimeAsync(FIRST_TOKEN_TIMEOUT_MS - 1);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.value).toEqual(timedOut("No progress within 360000 ms"));
  });

  it("waits longer between chunks when the model can stop to search", async () => {
    mockResponsesSend.mockImplementationOnce(
      streamingSend([{ afterMs: 1_000, content: "hello" }]),
    );
    const outcome = track(
      chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
        tier: "free",
        onDelta: () => {},
        webSearch: true,
        onSource: () => {},
      }),
    );

    await vi.advanceTimersByTimeAsync(1_000 + 2 * 60_000 - 1);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.value).toEqual(timedOut("No progress for 120000 ms"));
  });

  it("fails when the model reaches its ceiling before writing anything", async () => {
    mockResponsesSend.mockImplementationOnce(async () =>
      (async function* () {
        yield {
          type: "response.incomplete",
          response: { incompleteDetails: { reason: "max_output_tokens" } },
        };
      })(),
    );

    await expect(streamChat()).rejects.toBeInstanceOf(NoRoomToReply);
  });

  it("keeps what the model wrote before reaching its ceiling", async () => {
    mockResponsesSend.mockImplementationOnce(async () =>
      (async function* () {
        yield textDelta("cut ");
        yield textDelta("off");
        yield {
          type: "response.incomplete",
          response: { incompleteDetails: { reason: "max_output_tokens" } },
        };
      })(),
    );

    await expect(streamChat()).resolves.toBe("cut off");
  });

  it("doesn't count thinking as progress towards the between-chunk limit", async () => {
    mockResponsesSend.mockImplementationOnce(
      async (_request: unknown, { signal }: SendOptions) =>
        (async function* () {
          yield { type: "response.reasoning_text.delta", delta: "hmm" };
          await abortableWait(signal, 2 * BETWEEN_CHUNKS_TIMEOUT_MS);
          yield textDelta("answer");
        })(),
    );
    const outcome = track(
      chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
        tier: "free",
        onDelta: () => {},
        onReasoning: () => {},
      }),
    );

    await vi.advanceTimersByTimeAsync(2 * BETWEEN_CHUNKS_TIMEOUT_MS);
    expect(outcome.value).toBe("answer");
  });

  it("keeps waiting for the first token after an empty chunk", async () => {
    mockResponsesSend.mockImplementationOnce(
      async (_request: unknown, { signal }: SendOptions) =>
        (async function* () {
          yield textDelta("");
          await abortableWait(signal, 60_000);
          yield textDelta("answer");
        })(),
    );
    const outcome = track(streamChat());

    await vi.advanceTimersByTimeAsync(60_000);
    expect(outcome.value).toBe("answer");
  });

  it("keeps a slow but steady stream going", async () => {
    const chunks = Array.from({ length: 5 }, (_, index) => ({
      afterMs: BETWEEN_CHUNKS_TIMEOUT_MS - 1_000,
      content: `t${index}`,
    }));
    const deltas: string[] = [];
    mockResponsesSend.mockImplementationOnce(
      streamingSend(chunks, { end: true }),
    );
    const outcome = track(
      chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
        tier: "free",
        onDelta: (delta) => {
          deltas.push(delta);
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(5 * BETWEEN_CHUNKS_TIMEOUT_MS);
    expect(outcome.value).toBe("t0t1t2t3t4");
    expect(deltas).toEqual(["t0", "t1", "t2", "t3", "t4"]);
  });

  it("ends a stream that never stops sending before the claim lease expires", async () => {
    mockResponsesSend.mockImplementationOnce(
      async (_request: unknown, { signal }: SendOptions) =>
        (async function* () {
          for (;;) {
            await abortableWait(signal, 10_000);
            yield textDelta(".");
          }
        })(),
    );
    const outcome = track(streamChat());

    await vi.advanceTimersByTimeAsync(TOTAL_TIMEOUT_MS - 1);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.value).toEqual(
      timedOut("Operation took longer than 480000 ms"),
    );
    expect(TOTAL_TIMEOUT_MS).toBeLessThan(CLAIM_LEASE_MS);
  });

  /**
   * Node's fetch stops following the signal once the Request object has been
   * garbage collected, seconds into a streamed reply: the stream then runs on
   * whatever is aborted. These streams ignore the signal from the start.
   */
  describe("when the stream ignores the abort signal", () => {
    const wait = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));

    /** Sends a "." every `everyMs`, for ever, and records being closed. */
    function deafStream(everyMs: number) {
      const state = { closed: false };
      const stream = {
        [Symbol.asyncIterator]: () => ({
          async next() {
            await wait(everyMs);
            return { done: false as const, value: textDelta(".") };
          },
          async return() {
            state.closed = true;
            return { done: true as const, value: undefined };
          },
        }),
      };
      return { state, stream };
    }

    it("still ends a stream that never stops sending", async () => {
      const { stream, state } = deafStream(10_000);
      mockResponsesSend.mockResolvedValueOnce(stream);
      const outcome = track(streamChat());

      await vi.advanceTimersByTimeAsync(TOTAL_TIMEOUT_MS);

      expect(outcome.value).toEqual(
        timedOut("Operation took longer than 480000 ms"),
      );
      // Closing it is what ends the request, so the provider stops writing.
      expect(state.closed).toBe(true);
    });

    it("still gives up on a stream that goes quiet", async () => {
      // Quiet for longer than the limit between chunks.
      const { stream, state } = deafStream(BETWEEN_CHUNKS_TIMEOUT_MS * 10);
      mockResponsesSend.mockResolvedValueOnce(stream);
      const outcome = track(streamChat());

      await vi.advanceTimersByTimeAsync(BETWEEN_CHUNKS_TIMEOUT_MS * 10);
      expect(outcome.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(BETWEEN_CHUNKS_TIMEOUT_MS);

      expect(outcome.value).toEqual(timedOut("No progress for 30000 ms"));
      expect(state.closed).toBe(true);
    });

    it("still stops for the caller, and hands on nothing more after it", async () => {
      const { stream, state } = deafStream(1_000);
      mockResponsesSend.mockResolvedValueOnce(stream);
      const stop = new AbortController();
      const stopped = new Error("The reply was stopped");
      const deltas: string[] = [];
      const outcome = track(
        chat.complete(MODEL_ID, [{ role: "user", content: "yo" }], {
          onDelta: (delta) => void deltas.push(delta),
          signal: stop.signal,
          tier: "free",
        }),
      );

      await vi.advanceTimersByTimeAsync(3_500);
      expect(deltas).toEqual([".", ".", "."]);
      stop.abort(stopped);
      await vi.advanceTimersByTimeAsync(0);

      expect(outcome.value).toBe(stopped);
      expect(state.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(deltas).toEqual([".", ".", "."]);
    });
  });

  it("gives up on a title that never arrives", async () => {
    mockResponsesSend.mockImplementationOnce(
      (_request: unknown, { signal }: SendOptions) => abortableWait(signal),
    );
    const outcome = track(
      chat.generateTitle("conversation", "hello", { tier: "free" }),
    );

    await vi.advanceTimersByTimeAsync(TITLE_TIMEOUT_MS - 1);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.value).toEqual(
      timedOut("Operation took longer than 15000 ms"),
    );
  });
});

describe("generateTitle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses the title model, without reasoning, and returns a trimmed title", async () => {
    mockResponsesSend.mockResolvedValueOnce(
      responseOf("  Quarterly planning  "),
    );

    const title = await chat.generateTitle(
      "conversation",
      "How should we organize the next quarter?",
      { tier: "free" },
    );

    expect(title).toBe("Quarterly planning");
    expect(mockResponsesSend).toHaveBeenCalledWith(
      {
        responsesRequest: expect.objectContaining({
          model: "~openai/gpt-luna-latest",
          instructions: expect.stringContaining("Never answer"),
          input: [
            {
              role: "user",
              content:
                "<conversation>\nHow should we organize the next quarter?\n</conversation>",
            },
          ],
          maxOutputTokens: 24,
          reasoning: { effort: "none" },
        }),
      },
      { signal: expect.any(AbortSignal) },
    );
  });

  it("fails a title the model was cut off writing, rather than keep part of a reply", async () => {
    mockResponsesSend.mockResolvedValueOnce({
      ...responseOf(
        "I can't access the Reddit post from the link alone. Paste",
      ),
      status: "incomplete",
    });

    await expect(
      chat.generateTitle("conversation", "read https://reddit.com/r/x", {
        tier: "free",
      }),
    ).rejects.toThrow("cut off");
  });
});
