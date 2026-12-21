import * as data from "../data";
import { logger } from "@parley/server-kit/runtime/logger";
import type { DeliveryMetadata } from "../message-queue";
import type { UploadId } from "@parley/server-kit/ids";
import * as youtubeCaptions from "../youtubeCaptions";
import { completeAudioJob } from "./audioJob";
import { announceJobFinished } from "./audioJobWork";

const log = logger.child({ component: "youtube-captions" });

/**
 * A YouTube job's transcript, from the video's captions. The cloud only takes
 * captions for now: YouTube blocks this server's downloads, so a video without
 * them fails, telling the person to upload the file instead.
 */
export async function handleYoutubeCaptionsJob(
  {
    audioUploadId,
    userId,
    url,
  }: { audioUploadId: UploadId; userId: string; url: string },
  delivery: DeliveryMetadata,
) {
  // Each fetch spends a Supadata credit, so not for a job deleted while it
  // waited.
  const job = await data.jobs.findAudioJob(userId, audioUploadId);
  if (job?.status !== "queued") return;

  let captions;
  try {
    captions = await youtubeCaptions.fetchCaptions(url);
  } catch (error) {
    if (!(error instanceof youtubeCaptions.CaptionsError)) {
      log.error("Fetching captions failed", error, { audioUploadId });
    }
    await fail(
      audioUploadId,
      userId,
      error instanceof youtubeCaptions.CaptionsError
        ? error.message
        : youtubeCaptions.CAPTIONS_MESSAGES.unavailable,
    );
    return;
  }
  if (!captions) {
    await fail(
      audioUploadId,
      userId,
      youtubeCaptions.CAPTIONS_MESSAGES.noCaptions,
    );
    return;
  }

  // Corrected once the job is claimed, so a job another worker holds, or one
  // deleted meanwhile, isn't paid for twice.
  await completeAudioJob(audioUploadId, delivery, async (_job, cancelled) => ({
    segments: await youtubeCaptions.cleanCaptions(captions.segments, cancelled),
    language: captions.language,
    fromCaptions: true,
  }));
}

async function fail(audioUploadId: UploadId, userId: string, error: string) {
  await data.jobs.failAudioJobById(audioUploadId, error);
  announceJobFinished(userId, audioUploadId);
}
