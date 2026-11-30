import { z } from "zod";
import type { ServerEvents } from "@parley/contract";
import type { UploadId } from "@parley/server-kit/ids";

/**
 * Each queue is named for what its consumer does with a message, with `YT_`
 * on the ones only YouTube uploads go through. The API both publishes and
 * consumes them.
 */
export const QUEUES = {
  // Not plain `yt_fetch_captions`: that queue was declared without
  // single active consumer, and RabbitMQ won't change a queue's arguments.
  YT_FETCH_CAPTIONS: "yt_fetch_captions_single_consumer",
  TRANSCRIBE_AUDIO: "transcribe_audio",
  /** Background work a tool call started may be done: see agentTools/asyncWork.ts. */
  RESUME_AGENT_TOOL_CALLS: "resume_agent_tool_calls",
} as const;

export type Queue = (typeof QUEUES)[keyof typeof QUEUES];

/**
 * Queues only one consumer takes from at a time, across every API instance:
 * RabbitMQ's single active consumer. The other instances' consumers wait,
 * and the broker hands the queue to one of them if the active one goes.
 *
 * Captions: Supadata's free plan answers one request a second, and each
 * takes a couple of seconds, so one fetch at a time stays under it however
 * many instances there are.
 */
export const SINGLE_ACTIVE_CONSUMER_QUEUES: ReadonlySet<Queue> = new Set([
  QUEUES.YT_FETCH_CAPTIONS,
]);

const uploadId = z
  .string()
  .uuid()
  .transform((id) => id as UploadId);

/**
 * What each queue's messages carry. A consumer checks every message against
 * its schema rather than trusting the shape: one that doesn't fit is
 * dead-lettered before its handler runs.
 */
export const QUEUE_PAYLOAD_SCHEMAS = {
  /** A YouTube job, whose transcript is the video's captions. */
  [QUEUES.YT_FETCH_CAPTIONS]: z.object({
    audioUploadId: uploadId,
    userId: z.string(),
    /** The video alone, without the playlist or start time of the link pasted. */
    url: z.string(),
  }),

  [QUEUES.TRANSCRIBE_AUDIO]: z.object({
    audioUploadId: uploadId,
  }),

  /** Which work, by its kind and id, and whose it is. */
  [QUEUES.RESUME_AGENT_TOOL_CALLS]: z.object({
    kind: z.string(),
    resourceId: z.string(),
    userId: z.string(),
  }),
} as const satisfies Record<Queue, z.ZodTypeAny>;

export type QueuePayloads = {
  [Q in Queue]: z.output<(typeof QUEUE_PAYLOAD_SCHEMAS)[Q]>;
};

/**
 * An event for a user's GET /events streams, as it travels between API
 * instances (`mq.broadcast`). Every instance hears every one, and the one
 * holding the user's streams writes it to them.
 */
export type ServerEventMessage = {
  [E in keyof ServerEvents]: {
    userId: string;
    event: E;
    payload: ServerEvents[E];
  };
}[keyof ServerEvents];

/**
 * The shape checked on arrival. The payload is only checked to be an object:
 * the instances run the same code, and the contract types what they send.
 */
export const SERVER_EVENT_MESSAGE_SCHEMA = z.object({
  userId: z.string(),
  event: z.string(),
  payload: z.record(z.unknown()),
});
