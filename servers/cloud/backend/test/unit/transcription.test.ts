import { describe, it, expect, vi, beforeEach } from "vitest";
import { CACHE_KEYS } from "../../src/memory/modelLists";

const { mockModelsList, mockGetOrSetCache, mockTranscribeUrl } = vi.hoisted(
  () => ({
    mockModelsList: vi.fn(),
    mockGetOrSetCache: vi.fn(),
    mockTranscribeUrl: vi.fn(),
  }),
);

vi.mock("@deepgram/sdk", () => ({
  DeepgramClient: class {
    manage = { v1: { models: { list: mockModelsList } } };
    auth = { v1: { tokens: { grant: vi.fn() } } };
    listen = { v1: { media: { transcribeUrl: mockTranscribeUrl } } };
  },
}));

vi.mock("../../src/memory/modelLists", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/memory/modelLists")>()),
  getOrSet: mockGetOrSetCache,
}));

/** Caching itself is covered in modelLists.test.ts; here the fetch always runs. */
const runFetch = <T>(_name: unknown, fetch: () => Promise<T>) => fetch();

import * as transcription from "../../src/ai/transcription";
import { getTranscribeModelData } from "../../src/ai/transcription";

const sttResponse = {
  stt: [
    {
      name: "general",
      canonical_name: "nova-3-general",
      architecture: "nova-3",
      languages: ["en"],
      version: "1",
      uuid: "u1",
      batch: true,
      streaming: true,
      formatted_output: true,
    },
    { name: "general", canonical_name: "nova-2-general", uuid: "u2" },
  ],
};

const stillWanted = new AbortController().signal;

describe("transcribe", () => {
  beforeEach(() => {
    mockTranscribeUrl.mockReset();
  });

  /** A Deepgram answer whose utterances hold `words`, spoken by `language`. */
  function heard(
    words: {
      text: string;
      start: number;
      end: number;
      confidence: number;
      speaker?: number;
    }[],
    languages: string[] = [],
  ) {
    return {
      results: {
        channels: [{ alternatives: [{ languages }] }],
        utterances: [
          {
            start: words[0]?.start,
            end: words.at(-1)?.end,
            transcript: words.map((word) => word.text).join(" "),
            words: words.map(({ text, ...timing }) => ({
              word: text.toLowerCase(),
              punctuated_word: text,
              ...timing,
            })),
          },
        ],
      },
    };
  }

  it("answers Deepgram's utterances as segments, in the language it heard", async () => {
    mockTranscribeUrl.mockResolvedValue({
      results: {
        channels: [{ alternatives: [{ languages: ["de", "en"] }] }],
        utterances: [
          { start: 0.5, end: 2, transcript: "Hallo da." },
          { start: 4, end: 5.25, transcript: "Weiter." },
        ],
      },
    });

    expect(
      await transcription.transcribe(
        "nova-3-general",
        "https://audio",
        stillWanted,
      ),
    ).toEqual({
      segments: [
        { start: 0.5, end: 2, text: "Hallo da." },
        { start: 4, end: 5.25, text: "Weiter." },
      ],
      language: "de",
    });
    expect(mockTranscribeUrl).toHaveBeenCalledTimes(1);
    expect(mockTranscribeUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://audio",
        model: "nova-3-general",
        language: "multi",
        utterances: true,
      }),
      expect.objectContaining({ abortSignal: stillWanted }),
    );
  });

  it("hears Arabic on its own once", async () => {
    mockTranscribeUrl.mockResolvedValue(
      heard([{ text: "مرحبا", start: 0, end: 0.5, confidence: 0.99 }], ["ar"]),
    );

    expect(
      await transcription.transcribe(
        "nova-3-general",
        "https://audio",
        stillWanted,
      ),
    ).toEqual({
      segments: [{ start: 0, end: 0.5, text: "مرحبا" }],
      language: "ar",
    });
    expect(mockTranscribeUrl).toHaveBeenCalledTimes(1);
  });

  it("hears Arabic mixed with English again as Arabic, keeping each pass's own script", async () => {
    // Multi gets the English right and spells the Arabic as Persian; the
    // Arabic pass gets the Arabic right and turns the English into Arabic.
    const multi = heard(
      [
        { text: "یا", start: 0, end: 0.2, confidence: 0.9 },
        { text: "جماعه.", start: 0.2, end: 0.9, confidence: 0.9 },
        { text: "The", start: 1.0, end: 1.2, confidence: 0.92 },
        { text: "deadline", start: 1.2, end: 1.6, confidence: 0.9 },
        { text: "so", start: 1.7, end: 1.9, confidence: 0.53 },
        { text: "kan", start: 3.0, end: 3.2, confidence: 0.49 },
      ],
      ["fa"],
    );
    const arabic = heard([
      { text: "يا", start: 0, end: 0.2, confidence: 0.95 },
      { text: "جماعة", start: 0.2, end: 0.95, confidence: 0.96 },
      { text: "ذا", start: 0.95, end: 1.2, confidence: 0.81 },
      // Touches "deadline" and "so" without lying mostly over either.
      { text: "دي", start: 1.5, end: 1.75, confidence: 0.4 },
      { text: "كان", start: 2.95, end: 3.25, confidence: 1 },
    ]);
    mockTranscribeUrl.mockImplementation(async ({ language }) =>
      language === "ar" ? arabic : multi,
    );

    const { segments, language } = await transcription.transcribe(
      "nova-3-general",
      "https://audio",
      stillWanted,
    );

    expect(mockTranscribeUrl).toHaveBeenCalledTimes(2);
    expect(mockTranscribeUrl).toHaveBeenLastCalledWith(
      expect.objectContaining({ language: "ar" }),
      expect.anything(),
    );
    expect(segments).toEqual([
      { start: 0, end: 1.9, text: "يا جماعة The deadline دي so" },
      // Over 0.8 seconds after "so": a new segment.
      { start: 2.95, end: 3.25, text: "كان" },
    ]);
    // Four of the seven words kept are Arabic.
    expect(language).toBe("ar");
  });

  it("asks the multilingual pass, and only it, who is speaking", async () => {
    mockTranscribeUrl.mockResolvedValue({
      results: {
        channels: [{ alternatives: [{ languages: ["en"] }] }],
        utterances: [
          { start: 0, end: 1, transcript: "Hi.", speaker: 0 },
          { start: 1.2, end: 2, transcript: "Hello.", speaker: 1 },
        ],
      },
    });

    const { segments } = await transcription.transcribe(
      "nova-3-general",
      "https://audio",
      stillWanted,
    );

    expect(segments).toEqual([
      { start: 0, end: 1, text: "Hi.", speaker: 0 },
      { start: 1.2, end: 2, text: "Hello.", speaker: 1 },
    ]);
    expect(mockTranscribeUrl).toHaveBeenCalledWith(
      expect.objectContaining({ language: "multi", diarize_model: "latest" }),
      expect.anything(),
    );
  });

  it("gives the Arabic pass's words the speaker of the multilingual words under them", async () => {
    const multi = heard([
      { text: "Hey", start: 0, end: 0.3, confidence: 0.9, speaker: 0 },
      { text: "یا", start: 0.4, end: 0.6, confidence: 0.5, speaker: 1 },
    ]);
    const arabic = heard([
      { text: "يا", start: 0.4, end: 0.6, confidence: 0.95 },
    ]);
    mockTranscribeUrl.mockImplementation(async ({ language }) =>
      language === "ar" ? arabic : multi,
    );

    const { segments } = await transcription.transcribe(
      "nova-3-general",
      "https://audio",
      stillWanted,
    );

    expect(segments).toEqual([
      { start: 0, end: 0.3, text: "Hey", speaker: 0 },
      { start: 0.4, end: 0.6, text: "يا", speaker: 1 },
    ]);
    expect(mockTranscribeUrl).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ diarize_model: expect.anything() }),
      expect.anything(),
    );
  });

  it("is empty, in no language, when nothing was said", async () => {
    mockTranscribeUrl.mockResolvedValue({ results: { channels: [] } });

    expect(
      await transcription.transcribe(
        "nova-3-general",
        "https://audio",
        stillWanted,
      ),
    ).toEqual({ segments: [], language: null });
  });
});

describe("getTranscribeModelData", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("serves the catalog through its cache entry", async () => {
    const cached = { "nova-3-general": { name: "nova-3" } };
    mockGetOrSetCache.mockResolvedValue(cached);

    expect(await getTranscribeModelData()).toBe(cached);
    expect(mockGetOrSetCache).toHaveBeenCalledWith(
      CACHE_KEYS.deepgramTranscribeModels,
      expect.any(Function),
      { serveStale: true },
    );
    expect(mockModelsList).not.toHaveBeenCalled();
  });

  it("shapes the stt models it fetches from Deepgram", async () => {
    mockGetOrSetCache.mockImplementation(runFetch);
    mockModelsList.mockResolvedValue(sttResponse);

    const data = await getTranscribeModelData();

    expect(mockModelsList).toHaveBeenCalledTimes(1);
    // Keyed by canonical_name; nova-2-general doesn't say it serves batch.
    expect(Object.keys(data)).toEqual(["nova-3-general"]);
    expect(data["nova-3-general"]).toMatchObject({
      name: "general",
      canonicalName: "nova-3-general",
      formattedOutput: true,
    });
  });
});

describe("model", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetOrSetCache.mockImplementation(runFetch);
    mockModelsList.mockResolvedValue(sttResponse);
  });

  it("is Deepgram's current general model, by its canonical_name", async () => {
    expect(await transcription.model()).toBe("nova-3-general");
  });
});
