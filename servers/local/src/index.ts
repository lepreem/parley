const env = getApiEnv();

import { getApiEnv } from "./env";
import { EVERYONE, eventHub } from "./sse/hub";

import * as mq from "./message-queue/messageQueue";
import { resumeUnfinishedJobs } from "./transcription/audioTranscription";
import * as data from "./data";
import { closeDb, migrateDb } from "./db";
import { onShutdown } from "@parley/server-kit/runtime/shutdown";
import * as files from "./files";
import { logger } from "@parley/server-kit/runtime/logger";
import { handleTranscribeJob } from "./transcription/transcribeJob";
import { handleYoutubeFetch } from "./transcription/youtubeFetch";

import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { closeServer } from "@parley/server-kit/runtime/closeServer";
import * as memory from "./memory";
import { createApp } from "./app";
import { forPhone, forThisMachine, receivePhoneAccess } from "./allowedHosts";

// From the desktop app, when it started this process. Nothing arrives otherwise.
process.on("message", receivePhoneAccess);

await migrateDb();

// Before anything can write a file, so none is mid-write.
const orphans = await files.removeOrphans(
  await data.attachments.findAttachmentIds(),
);
if (orphans > 0) logger.info("Removed files no row uses", { count: orphans });

// createApp() runs the fail-fast preflight: if any third-party dependency is
// down, the API never starts.
const app = await createApp();
const port = env.PORT;

// Before the consumers start, so what the last run left unfinished goes first.
await resumeUnfinishedJobs();

// Listening starts here, on the loopback interface only: nothing on the
// network can reach it.
const hostname = "127.0.0.1";
const server = serve({ fetch: forThisMachine(app), port, hostname }, () => {
  logger.info(`Listening on http://${hostname}:${port}`);
});
// Refuses everyone until the desktop app turns phone access on.
const phoneServer =
  env.PHONE_PORT === undefined
    ? undefined
    : serve({ fetch: forPhone(app), port: env.PHONE_PORT, hostname });

mq.consume(
  mq.queues.TRANSCRIBE_DONE,
  ({ audioUploadId }) => {
    eventHub.send(EVERYONE, "jobUpdated", { audioUploadId });
  },
  { attempts: 1 },
);
// The YouTube fetch retries on its own, so the message gets one attempt.
mq.consume(mq.queues.YT_FETCH, handleYoutubeFetch, { attempts: 1 });
// The fetch couldn't get the audio: mark the job failed and notify the user.
// The row was created by POST /upload/youtube.
mq.consume(
  mq.queues.YT_FETCH_FAILED,
  async ({ audioUploadId, error }) => {
    await data.jobs.failAudioJobById(
      audioUploadId,
      error ?? "Failed to fetch YouTube audio",
    );
    eventHub.send(EVERYONE, "jobUpdated", { audioUploadId });
  },
  { attempts: 2 },
);

/**
 * Every attempt at an audio job transcribes the whole file again, which can
 * take minutes, so a failed job gets one more try, not several.
 */
const TRANSCRIBE_ATTEMPTS = 2;

mq.consume(mq.queues.TRANSCRIBE, handleTranscribeJob, {
  attempts: TRANSCRIBE_ATTEMPTS,
});
mq.consume(mq.queues.CAPTION_TRANSCRIPT, handleTranscribeJob, {
  attempts: TRANSCRIBE_ATTEMPTS,
});

/**
 * Stop taking work, stop what's running, then let go of the connections.
 *
 * The servers stop listening first, so nothing starts that the exit would cut
 * off. Requests they already have are answered.
 *
 * Quitting the app stops the replies being written, as the stop button would:
 * the program ends its turn and records what it had, which is saved, marked
 * stopped, and the conversation is free. Exiting mid-reply would lose the
 * question and leave the conversation refusing messages until the claim's
 * lease ran out. The desktop app waits 20 seconds before it kills the server;
 * a stopped program gets five to end its turn.
 *
 * The transcription in progress gets the grace period to finish rather than
 * running again from the start. Abandoning it would still be correct: the
 * next startup queues every unfinished job again, so a transcription that
 * outlasts the grace period simply runs again.
 */
onShutdown(
  async () => {
    const serversClosed = Promise.all(
      [server, phoneServer].map((open) =>
        open ? closeServer(open as Server) : undefined,
      ),
    );
    memory.repliesInProgress.stopAllAfter(0);
    await Promise.all([
      mq.stopConsuming(),
      // Not left to the servers closing: a reply whose page has gone holds no
      // connection.
      memory.repliesInProgress.whenIdle(),
    ]);
    // After the work, so a page still open hears how it ended. An open event
    // stream would hold the server open until it ended.
    await eventHub.close();
    await serversClosed;
    // A request still being prepared when the wait above ended, whose page
    // then went.
    await memory.repliesInProgress.whenIdle();
    await closeDb();
  },
  { graceMs: 30_000 },
);
