import type { ServerEvents } from "@parley/contract";
import { createEventHub } from "@parley/server-kit/sse/hub";
import { logger } from "@parley/server-kit/runtime/logger";
import * as mq from "../message-queue";

const log = logger.child({ component: "events" });

/**
 * The GET /events streams this instance's clients hold open, by user id: a
 * user hears only their own jobs' events.
 */
const streams = createEventHub<string>();

/**
 * The user's GET /events streams. `send` goes through RabbitMQ to every API
 * instance, because the one sending isn't always the one holding the user's
 * streams: a queue hands a job to whichever instance takes it first, and a
 * stream opened before the instances changed stays where it is.
 */
export const eventHub = {
  stream: streams.stream,
  close: streams.close,
  send<E extends keyof ServerEvents>(
    userId: string,
    event: E,
    payload: ServerEvents[E],
  ) {
    mq.broadcast({ userId, event, payload } as mq.ServerEventMessage).catch(
      (error: unknown) =>
        log.error("Failed to send an event", error, { event }),
    );
  },
};

/**
 * Writes every instance's events to this instance's streams. Runs once, at
 * startup, before the API takes requests.
 */
export function relayServerEvents() {
  return mq.listenToServerEvents(({ userId, event, payload }) =>
    streams.send(userId, event, payload),
  );
}
