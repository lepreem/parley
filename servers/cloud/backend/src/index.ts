import { getEnv } from "./env";
import { eventHub, relayServerEvents } from "./sse/hub";

import * as mq from "./message-queue";
import * as recurring from "./recurring";
import * as agentTools from "./agentTools";
import * as turns from "./chat/turn";
import { onShutdown } from "@parley/server-kit/runtime/shutdown";
import {
  getTranscriptionConcurrency,
  handleTranscribeJob,
} from "./transcription/transcribeJob";
import { handleYoutubeCaptionsJob } from "./transcription/youtubeCaptionsJob";

import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { closeServer } from "@parley/server-kit/runtime/closeServer";
import { createApp } from "./app";
import * as memory from "./memory";

const env = getEnv();

// createApp() runs the fail-fast preflight: if any third-party dependency is
// down (incl. RabbitMQ, which it also connects), the API never starts.
const app = await createApp();
const port = env.PORT;

// Before the first GET /events, so no stream misses an event sent while it
// opened.
await relayServerEvents();

/**
 * How long an idle keep-alive connection stays open. Caddy reuses its
 * connections to the API, and if Node closes one first (by default after
 * about 6 s), a request Caddy sends on it at that moment is reset and the
 * user's request fails. So this outlasts the 60 s Caddy keeps an idle one
 * (deploy/parley.caddy); keep it above that. Shutdown isn't held up by it:
 * closeServer() drops idle connections as they go idle.
 */
const KEEP_ALIVE_TIMEOUT_MS = 65_000;

const server = serve({
  fetch: app.fetch,
  port,
  serverOptions: { keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS },
});

/**
 * Every attempt at an audio job can be a billed Deepgram call (which retries
 * once on its own), so a failed job gets one more try, not several.
 */
const TRANSCRIBE_ATTEMPTS = 2;

await mq.consume(mq.queues.TRANSCRIBE_AUDIO, handleTranscribeJob, {
  attempts: TRANSCRIBE_ATTEMPTS,
  prefetch: getTranscriptionConcurrency(),
});
// One at a time, across every instance: the queue has a single active
// consumer (SINGLE_ACTIVE_CONSUMER_QUEUES). A second attempt fetches again,
// spending another credit, so it's only for a failure saving the captions.
await mq.consume(mq.queues.YT_FETCH_CAPTIONS, handleYoutubeCaptionsJob, {
  attempts: 2,
});

// Background tool calls whose work may be done (agentTools/asyncWork.ts).
// The handler only marks the calls ready and starts their replies, without
// waiting for them, so a message is settled at once; the calls' rows, not the
// message, carry them from there, and the sweep picks up any left behind.
await mq.consume(
  mq.queues.RESUME_AGENT_TOOL_CALLS,
  async (work) => {
    const ready = await agentTools.readyCalls(work);
    void turns.resumeCalls(ready);
  },
  { attempts: 3 },
);

// The sweeps (src/recurring/): storage and guests every hour, background tool
// calls every 30 seconds.
const stopRecurring = recurring.start();

/**
 * How long shutdown may take before the process exits anyway. Docker has to
 * wait longer than this before it kills the container, or the drain below is
 * cut short: `stop_grace_period` in compose.yaml.
 */
const SHUTDOWN_GRACE_MS = 30_000;

/**
 * How long replies being written get to finish. The ones still going are then
 * stopped as the stop button would stop them, which leaves the rest of the
 * grace to save them.
 */
const REPLY_GRACE_MS = 20_000;

/**
 * Stop taking work, let what is running finish, then let go of the
 * connections.
 *
 * The server stops listening first, so nothing starts that the exit would
 * cut off. Requests it already has are answered.
 *
 * A reply being written gets REPLY_GRACE_MS to finish. A turn saves nothing
 * until its reply is done, and holds its conversation until then, so exiting
 * mid-reply would lose the question and leave the conversation refusing
 * messages until the claim's lease ran out. One still going when the time is
 * up is stopped instead: what it wrote is saved, marked stopped, and the
 * conversation is free.
 *
 * Transcriptions in progress get the whole grace to finish rather than
 * paying Deepgram twice for them. Abandoning one is still correct: its
 * delivery goes unacked and the next process reclaims the job under a new
 * claim token, so a transcription that outlasts the grace is simply
 * redelivered.
 *
 * A background tool's result being answered is a reply like any other, but
 * nothing asked for it: its call is claimed before its reply starts, so it's
 * waited for by itself. The ones not claimed yet are left for the next sweep.
 */
onShutdown(
  async () => {
    // serve() is typed for HTTP/2 servers too; this one is node:http's.
    const serverClosed = closeServer(server as Server);
    memory.repliesInProgress.stopAllAfter(REPLY_GRACE_MS);
    await Promise.all([
      mq.stopConsuming(),
      stopRecurring(),
      // Not left to the server closing: a reply whose page has gone holds no
      // connection.
      memory.repliesInProgress.whenIdle(),
      // Nor to that: a result's call is claimed before its reply is there to
      // wait for.
      memory.resumedCalls.stop(),
    ]);
    // After the work, so a page still open hears how it ended. An open event
    // stream would hold the server open until it ended.
    await eventHub.close();
    await serverClosed;
    // A request still being prepared when the wait above ended, whose page
    // then went.
    await memory.repliesInProgress.whenIdle();
    await mq.close();
  },
  { graceMs: SHUTDOWN_GRACE_MS },
);
