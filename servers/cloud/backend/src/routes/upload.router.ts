import { Hono } from "hono";
import * as uploadController from "../controllers/upload.controller";
import {
  uploadConfirmRateLimiter,
  uploadRateLimiter,
  youtubeDailyRateLimiter,
} from "../middleware/rateLimit.middleware";
import {
  requireFeature,
  requireAuth,
  type AuthEnv,
} from "../middleware/auth.middleware";
import { agentTool } from "../agentTools";
import { imagesRouter } from "./images.router";

export const uploadRouter = new Hono<AuthEnv>();

// Mounted above the `use()` below, so the sub-router declares its own auth and
// budgets — which is what keeps an image *read* off the upload budget.
uploadRouter.route("/image", imagesRouter);

// Budgets are per route: one upload is a mint and a confirm, and only the
// mint stands for the upload.
uploadRouter.use("*", requireAuth, requireFeature("attachments"));

uploadRouter.post(
  "/audio",
  uploadRateLimiter,
  ...uploadController.handleAudioUploadUrl,
);
uploadRouter.post(
  "/audio/confirm",
  uploadConfirmRateLimiter,
  ...uploadController.handleAudioConfirm,
);
uploadRouter.post(
  "/youtube",
  uploadRateLimiter,
  youtubeDailyRateLimiter,
  ...agentTool(
    {
      name: "add_youtube_transcript",
      description:
        "Get the transcript of a YouTube video from its captions, to read, summarise or answer questions about it. Pass the video's link as youtubeUrl and useCaptionsIfAvailable: true. The transcript takes a little while, and comes to you as a new message once it's ready.",
      effect: "change",
      feature: "attachments",
      async: { waitsFor: "audioJob", idFrom: "audioUploadId" },
    },
    uploadController.handleYoutubeUpload,
  ),
);
