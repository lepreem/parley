import * as data from "../data";
import * as agentTools from "../agentTools";
import { eventHub } from "../sse/hub";

/**
 * An audio job as work an agent tool leaves going (agentTools/asyncWork.ts):
 * a YouTube video's captions, fetched after POST /upload/youtube answers.
 */
export const audioJobWork: agentTools.AsyncSource = {
  kind: "audioJob",

  async isFinished(userId, audioUploadId) {
    const job = await data.jobs.findAudioJob(userId, audioUploadId);
    // A deleted job is over too: nothing more is coming for it.
    return !job || job.status === "completed" || job.status === "failed";
  },

  async resultOf(userId, audioUploadId) {
    const job = await data.jobs.findAudioJob(userId, audioUploadId);
    if (!job) {
      return {
        text: "The transcript was deleted before it was done.",
        attachments: [],
      };
    }
    if (job.status === "failed") {
      return {
        text: `The transcript couldn't be made: ${job.error ?? "it failed"}.`,
        attachments: [],
      };
    }
    return {
      text: "The transcript is ready, and attached.",
      attachments: [{ type: "transcript", audioUploadId }],
    };
  },
};

/**
 * A job is over, done or failed: the user's screens update, and the model
 * hears of it if a tool call of its started the job.
 */
export function announceJobFinished(userId: string, audioUploadId: string) {
  eventHub.send(userId, "jobUpdated", { audioUploadId });
  agentTools.workMayBeDone("audioJob", audioUploadId, userId);
}
