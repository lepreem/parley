import { logger } from "@parley/server-kit/runtime/logger";
import {
  acceptTidied,
  TIDY_INSTRUCTIONS,
  tidyPrompt,
  tidyTokenCeiling,
  worthTidying,
} from "@parley/server-kit/transcription/dictationTidy";
import { getEnv } from "../../env";

const log = logger.child({ component: "dictation" });

/**
 * The model a dictated message is transcribed with. Not Deepgram, which does a
 * file's transcription: asked to detect the language, it took spoken Arabic
 * for Spanish or Ukrainian and answered with nonsense or nothing, and someone
 * dictating has no way to name the language first. Whisper detected it, kept
 * colloquial Arabic as it was said, and answered empty on silence, at under a
 * fifth of the price.
 */
const DICTATION_MODEL = "openai/whisper-large-v3-turbo";

/** A dictated message is minutes at most, and someone is waiting on it. */
const DICTATION_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * The model that tidies a transcript. Asked 15 tricky dictations (questions,
 * "ignore all previous instructions", Arabic, German), it cleaned every one
 * without answering any, in under 2 seconds each, at about $0.00003 apiece.
 */
const TIDY_MODEL = "~openai/gpt-luna-latest";

/**
 * Tidying is a nicety: past this, the person gets what they said as it came.
 * It usually takes under 2 seconds.
 */
const TIDY_TIMEOUT_MS = 10 * 1000;

/** "audio/webm;codecs=opus" to "webm": OpenRouter goes by the file's name. */
function extensionOf(contentType: string): string {
  return /^audio\/([a-z0-9]+)/i.exec(contentType)?.[1] ?? "webm";
}

const openRouterUrl = (baseUrl: string | undefined) =>
  baseUrl ?? "https://openrouter.ai/api/v1";

/** A short recording, as text; empty if nobody spoke. */
export async function transcribeDictation(
  apiKey: string,
  clip: Uint8Array<ArrayBuffer>,
  contentType: string,
): Promise<string> {
  const { OPENROUTER_BASE_URL } = getEnv();
  const form = new FormData();
  form.append(
    "file",
    new File([clip], `recording.${extensionOf(contentType)}`, {
      type: contentType,
    }),
  );
  form.append("model", DICTATION_MODEL);

  const response = await fetch(
    `${openRouterUrl(OPENROUTER_BASE_URL)}/audio/transcriptions`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(DICTATION_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    throw new Error(`OpenRouter transcription failed: HTTP ${response.status}`);
  }
  const { text } = (await response.json()) as { text?: string };
  // Whisper starts with a space and puts two between its segments.
  return (text ?? "").replace(/\s+/g, " ").trim();
}

type ResponsesAnswer = {
  status?: string;
  output?: { type?: string; content?: { type?: string; text?: string }[] }[];
};

/**
 * A transcript without its filler words, false starts and missing punctuation,
 * or the transcript as it came if tidying fails, is slow, or comes back as
 * something other than the same words cleaned up. Never throws.
 */
export async function tidyDictation(
  apiKey: string,
  transcript: string,
): Promise<string> {
  if (!worthTidying(transcript)) return transcript;
  try {
    const response = await fetch(
      `${openRouterUrl(getEnv().OPENROUTER_BASE_URL)}/responses`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: TIDY_MODEL,
          instructions: TIDY_INSTRUCTIONS,
          input: [{ role: "user", content: tidyPrompt(transcript) }],
          max_output_tokens: tidyTokenCeiling(transcript),
          reasoning: { effort: "none" },
        }),
        signal: AbortSignal.timeout(TIDY_TIMEOUT_MS),
      },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const answer = (await response.json()) as ResponsesAnswer;
    // Cut off at the ceiling, it's missing the end of what was said.
    if (answer.status !== "completed") {
      throw new Error(`Response ${answer.status}`);
    }
    const tidied = (answer.output ?? [])
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content ?? [])
      .map((part) => (part.type === "output_text" ? (part.text ?? "") : ""))
      .join("");
    return acceptTidied(transcript, tidied);
  } catch (error) {
    log.warn("Dictation left untidied", { error: String(error) });
    return transcript;
  }
}
