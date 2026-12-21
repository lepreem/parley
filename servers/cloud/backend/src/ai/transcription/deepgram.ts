/** A file's speech-to-text, from Deepgram, and Deepgram's list of models. */

import { DeepgramClient } from "@deepgram/sdk";
import type { TranscriptSegment } from "@parley/server-kit/transcription/transcript";
import { getEnv } from "../../env";

const deepgram = new DeepgramClient({
  apiKey: getEnv().DEEPGRAM_API_KEY,
  // The load test's stand-in; unset, the SDK uses Deepgram itself.
  baseUrl: getEnv().DEEPGRAM_BASE_URL,
});

/**
 * Deepgram transcribes a multi-hour file in one job, but a long one can take
 * minutes to come back — far past the SDK's default timeout. Retries are held
 * to one because every attempt is billed for the full audio duration.
 */
const TRANSCRIBE_TIMEOUT_SECONDS = 20 * 60;
const TRANSCRIBE_MAX_RETRIES = 1;

/** Startup health check: fails if Deepgram is unreachable or rejects the API key. */
export async function ping(): Promise<void> {
  await deepgram.auth.v1.tokens.grant();
}

/** What Deepgram heard in a file, and in what language. */
export type Transcription = {
  /** Deepgram's utterances, each a stretch of speech between pauses. */
  segments: TranscriptSegment[];
  /**
   * The language Deepgram heard most ("de", "ar"); null if it named none.
   * A recording in two languages is still stored under one.
   */
  language: string | null;
};

/** Deepgram's answer to one request, with only what transcribe reads. */
type Pass = {
  utterances: {
    start?: number;
    end?: number;
    transcript?: string;
    speaker?: number;
  }[];
  words: Word[];
  languages: string[];
};

type Word = {
  start: number;
  end: number;
  confidence: number;
  word: string;
  punctuated_word?: string;
  speaker?: number;
};

/**
 * The audio at `audioUrl`, transcribed in the language it's spoken in, even
 * when a speaker switches between languages mid-sentence.
 *
 * Deepgram's multilingual mode ("multi") does this. On test recordings it
 * matched language detection word for word in English and German and got
 * Jordanian Arabic exactly, where detection took it for Dutch and answered
 * nonsense; detection also dropped every Arabic word from a recording that
 * mixed the two. Multi is billed a little above a single language.
 *
 * Multi still spells Arabic that's mixed with English badly, as Persian or in
 * Latin letters, so a recording with both scripts in it is heard a second
 * time as Arabic and the two are put together word by word (mergeArabic).
 * That pass is billed again, but only for such recordings.
 *
 * Deepgram also tells the people speaking apart (diarization), free on
 * recorded audio, so each segment says who spoke it. Only the multilingual
 * pass does: two passes would number the same people differently, so the
 * Arabic pass's words take the speaker of the multilingual words they lie
 * over (speakerFrom).
 */
export async function transcribe(
  model: string,
  audioUrl: string,
  abortSignal: AbortSignal,
): Promise<Transcription> {
  const heard = await listen(model, audioUrl, "multi", abortSignal);
  const language = heard.languages[0] ?? null;

  const words = heard.words.map(spelling);
  if (!(words.some(isArabicScript) && words.some(isLatinScript))) {
    return { segments: utteranceSegments(heard), language };
  }

  const asArabic = await listen(model, audioUrl, "ar", abortSignal);
  const merged = mergeArabic(
    heard.words,
    speakerFrom(heard.words, asArabic.words),
  );
  return { segments: wordSegments(merged), language: mergedLanguage(merged) };
}

async function listen(
  model: string,
  audioUrl: string,
  language: "multi" | "ar",
  abortSignal: AbortSignal,
): Promise<Pass> {
  const response = await deepgram.listen.v1.media.transcribeUrl(
    {
      url: audioUrl,
      model,
      language,
      smart_format: true,
      utterances: true,
      ...(language === "multi" && { diarize_model: "latest" }),
    },
    {
      timeoutInSeconds: TRANSCRIBE_TIMEOUT_SECONDS,
      maxRetries: TRANSCRIBE_MAX_RETRIES,
      abortSignal,
    },
  );

  // The response type also covers the callback mode, which answers with just a
  // request id. We never pass `callback`, so a body without results is a bug
  // rather than something to poll for.
  if (!("results" in response)) {
    throw new Error("Deepgram returned no transcription results");
  }

  const utterances = response.results.utterances ?? [];
  return {
    utterances,
    // Taken from the utterances because the SDK's types give their words the
    // punctuated spelling and leave it off the channel's.
    words: utterances.flatMap((utterance) =>
      (utterance.words ?? []).map((word) => ({
        start: word.start ?? 0,
        end: word.end ?? word.start ?? 0,
        confidence: word.confidence ?? 0,
        word: word.word ?? "",
        punctuated_word: word.punctuated_word,
        speaker: word.speaker,
      })),
    ),
    languages: languagesOf(response.results.channels[0]?.alternatives?.[0]),
  };
}

/**
 * The languages multi heard, most first. Deepgram sends them on the
 * alternative, but the SDK's types don't list the field.
 */
function languagesOf(alternative: object | undefined): string[] {
  if (!alternative || !("languages" in alternative)) return [];
  const { languages } = alternative;
  return Array.isArray(languages)
    ? languages.filter((language) => typeof language === "string")
    : [];
}

const ARABIC_SCRIPT = /[\u0600-\u06FF]/;
const LATIN_SCRIPT = /[A-Za-z\u00C0-\u024F]/;

function spelling(word: Word): string {
  return word.punctuated_word ?? word.word;
}

function isArabicScript(text: string): boolean {
  return ARABIC_SCRIPT.test(text);
}

function isLatinScript(text: string): boolean {
  return LATIN_SCRIPT.test(text);
}

/**
 * One transcript from two hearings of the same recording: the Latin-script
 * words from the multilingual pass, which gets English right, and the
 * Arabic-script words from the Arabic pass, which gets Arabic right. Each pass
 * also fills the other language's stretches with guesses (Arabic in Latin
 * letters, English as Arabic-sounding words), so where a word from one pass
 * lies over a word from the other, the one Deepgram is surer of stays.
 *
 * Words are taken surest first, each kept unless it lies mostly over one
 * already kept: Deepgram's word timings touch and slightly overlap, so any
 * overlap at all would drop real words at every change of language.
 */
function mergeArabic(multi: Word[], arabic: Word[]): Word[] {
  const candidates = [
    ...multi.filter((word) => !isArabicScript(spelling(word))),
    ...arabic.filter((word) => isArabicScript(spelling(word))),
  ].sort((a, b) => b.confidence - a.confidence);

  const kept: Word[] = [];
  for (const word of candidates) {
    if (!kept.some((other) => mostlyOverlap(word, other))) kept.push(word);
  }
  return kept.sort((a, b) => a.start - b.start);
}

/**
 * "ar" if most of a merged transcript's words are Arabic, otherwise "en". Not
 * the multilingual pass's own label: on both test recordings it named the
 * language its misspelled Arabic looked like (Persian, Malay).
 */
function mergedLanguage(words: Word[]): string {
  const arabic = words.filter((word) => isArabicScript(spelling(word)));
  return arabic.length * 2 > words.length ? "ar" : "en";
}

/**
 * The Arabic pass's words, each with the speaker of the multilingual word it
 * overlaps most, or else the one nearest it in time. Both passes heard the
 * same recording, so a word's timing says who spoke it.
 */
function speakerFrom(multi: Word[], arabic: Word[]): Word[] {
  if (!multi.some((word) => word.speaker !== undefined)) return arabic;

  return arabic.map((word) => {
    let best: Word | undefined;
    let bestScore = -Infinity;
    for (const other of multi) {
      if (other.speaker === undefined) continue;
      // Overlap in seconds; a gap counts as negative overlap.
      const score =
        Math.min(word.end, other.end) - Math.max(word.start, other.start);
      if (score > bestScore) {
        best = other;
        bestScore = score;
      }
    }
    return { ...word, speaker: best?.speaker };
  });
}

function mostlyOverlap(a: Word, b: Word): boolean {
  const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  const shorter = Math.min(a.end - a.start, b.end - b.start);
  return overlap > 0 && overlap >= shorter / 2;
}

function utteranceSegments(pass: Pass): TranscriptSegment[] {
  return pass.utterances.map((utterance) => ({
    start: utterance.start ?? 0,
    end: utterance.end ?? utterance.start ?? 0,
    text: utterance.transcript ?? "",
    ...(utterance.speaker !== undefined && { speaker: utterance.speaker }),
  }));
}

/**
 * Merged words, grouped into segments where the speaker pauses or someone else
 * speaks, the way Deepgram splits its utterances (0.8 seconds of silence by
 * default).
 */
const UTTERANCE_PAUSE_SECONDS = 0.8;

function wordSegments(words: Word[]): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  let previous: Word | undefined;
  for (const word of words) {
    const current = segments.at(-1);
    if (
      current &&
      previous &&
      word.speaker === previous.speaker &&
      word.start - previous.end < UTTERANCE_PAUSE_SECONDS
    ) {
      current.text += ` ${spelling(word)}`;
      current.end = word.end;
    } else {
      segments.push({
        start: word.start,
        end: word.end,
        text: spelling(word),
        ...(word.speaker !== undefined && { speaker: word.speaker }),
      });
    }
    previous = word;
  }
  return segments;
}

/**
 * Every speech-to-text model Deepgram lists, once per version, language set
 * and mode.
 */
export async function listModels() {
  const response = await deepgram.manage.v1.models.list();

  return (response.stt ?? []).flatMap((model) => {
    const id = model.canonical_name ?? model.name;
    if (!id) return [];
    return [
      {
        name: model.name ?? id,
        canonicalName: id,
        architecture: model.architecture,
        languages: model.languages,
        version: model.version,
        uuid: model.uuid,
        batch: model.batch,
        streaming: model.streaming,
        formattedOutput: model.formatted_output,
      },
    ];
  });
}
