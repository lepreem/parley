import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import type { QueuedYoutube, UploadedAudio } from "@parley/contract";
import * as data from "../../../core/data";
import { queueAudioTranscription } from "../../../core/audioTranscription";
import * as files from "../../../core/files";
import * as mq from "../../../core/message-queue/messageQueue";
import { CTX_KEYS } from "../../../core/keys";
import type { UploadId } from "@parley/server-kit/ids";
import {
  youtubePlaceholderName,
  youtubeWatchUrl,
} from "@parley/contract/youtube";

/**
 * POST /upload/audio — speech audio, stored under an id minted here and queued
 * for transcription. The file is written before its rows; a crash in between
 * leaves a file the next startup removes.
 */
export async function handleAudioUpload(c: Context) {
  const file: File = c.get(CTX_KEYS.file);
  const fileName: string = c.get(CTX_KEYS.fileName);
  const source = c.get(CTX_KEYS.audioSource);
  const audioUploadId: UploadId = randomUUID();

  await files.write(
    { kind: "audio", uploadId: audioUploadId },
    new Uint8Array(await file.arrayBuffer()),
  );
  await queueAudioTranscription({
    audioUploadId,
    source,
    fileName,
    mimeType: file.type,
    sizeBytes: file.size,
  });

  return c.json({
    audioUploadId,
    fileName,
    size: file.size,
    mimeType: file.type,
    source,
  } satisfies UploadedAudio);
}

/** POST /upload/youtube — a YouTube video, fetched off the queue. */
export async function handleYoutubeUpload(c: Context) {
  const url = c.get(CTX_KEYS.youtubeUrl);
  const youtubeVideoId = c.get(CTX_KEYS.youtubeVideoId);
  const useCaptionsIfAvailable = c.get(CTX_KEYS.useCaptionsIfAvailable);

  // Added before, the same way: the source that's there, not another copy.
  const existing = await data.jobs.findYoutubeJob(
    youtubeVideoId,
    useCaptionsIfAvailable,
  );
  if (existing) {
    return c.json({
      audioUploadId: existing.audioUploadId,
      source: "youtube",
      url,
    } satisfies QueuedYoutube);
  }

  const audioUploadId: UploadId = randomUUID();

  // Created queued with placeholder metadata, named for the video once the
  // fetch has its title. When asked to, the fetch tries the video's captions
  // first and sends them on as the transcript; otherwise it writes audio
  // under `audioUploadId` to be transcribed.
  await data.jobs.createAudioJob({
    audioUploadId,
    source: "youtube",
    youtubeVideoId,
    useCaptionsIfAvailable,
    fileName: youtubePlaceholderName(youtubeVideoId),
    mimeType: null,
    sizeBytes: 0,
  });

  mq.publish(mq.queues.YT_FETCH, {
    audioUploadId,
    // Only the video: a playlist or start time on the link the user pasted
    // is nothing the fetch should act on.
    url: youtubeWatchUrl(youtubeVideoId),
    useCaptionsIfAvailable,
  });
  return c.json({
    audioUploadId,
    source: "youtube",
    url,
  } satisfies QueuedYoutube);
}
