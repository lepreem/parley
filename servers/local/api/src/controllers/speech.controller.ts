import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DictatedSpeech } from "@parley/contract";
import type { Context } from "hono";
import { logger, messageOf } from "@parley/server-kit/runtime/logger";
import { tidyDictation } from "../../../core/ai/ai_chat_client";
import { dictateAI } from "../../../core/ai/ai_transcribe_client";
import * as memory from "../memory";

const log = logger.child({ component: "dictation" });

/**
 * The transcript tidied on the person's own Claude Code or Codex, or as it
 * came if neither can do it: tidying is a nicety, never a reason to fail.
 */
async function tidied(transcript: string, signal: AbortSignal) {
  try {
    return await tidyDictation(
      transcript,
      await memory.chatCatalog.helper(),
      signal,
    );
  } catch (error) {
    if (signal.aborted) throw error;
    log.warn("Dictation left untidied", { error: messageOf(error) });
    return transcript;
  }
}

/**
 * POST /speech/transcribe: a dictated message, as text, tidied of filler words
 * and stumbles. ffmpeg reads from a
 * file, so the recording spends the transcription in a temporary one, and
 * nothing is kept.
 */
export async function handleDictation(
  c: Context<{ Variables: { audioClip: Uint8Array<ArrayBuffer> } }>,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "parley-dictation-"));
  try {
    const audioPath = path.join(directory, "recording");
    await writeFile(audioPath, c.var.audioClip);
    // The request's signal fires if whoever sent it goes away.
    const transcript = await dictateAI(audioPath, c.req.raw.signal);
    const text = await tidied(transcript, c.req.raw.signal);
    return c.json({ text } satisfies DictatedSpeech);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
