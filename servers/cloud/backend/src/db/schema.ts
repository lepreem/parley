import { AVATAR_COLORS, AVATAR_GLYPHS } from "@parley/contract/avatars";
import { USERNAME_MAX_LENGTH } from "@parley/contract/profile";
import type { JobSource, ReasoningEffort } from "@parley/contract";
import type { Tier } from "@parley/contract/tiers";
import type { StoredSource } from "@parley/server-kit/webSources";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { pgEnum } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { TranscriptSegment } from "@parley/server-kit/transcription/transcript";

export const jobStatusEnum = pgEnum("job_status", [
  "queued",
  "processing",
  "completed",
  "failed",
] as const);
/** What a job's audio came from. */
export const jobSourceEnum = pgEnum("job_source", [
  "audio",
  "video",
  "youtube",
] as const satisfies readonly JobSource[]);
export const attachmentKindEnum = pgEnum("attachment_kind", [
  "image",
  "audio",
] as const);
/** Everything the buckets store. */
export const storedObjectKindEnum = pgEnum("stored_object_kind", [
  "image",
  "audio",
] as const);
export const storageLedgerStatusEnum = pgEnum("storage_ledger_status", [
  "pending",
  "confirmed",
  "deleted",
] as const);
export const DEFAULT_CONVERSATION_TITLE = "New conversation";
export const chatRoleEnum = pgEnum("chat_role", ["user", "assistant"] as const);
/** Where a background tool call is: see AsyncToolCalls. */
export const asyncToolCallStatusEnum = pgEnum("async_tool_call_status", [
  "pending",
  "ready",
  "resuming",
  "resumed",
  "failed",
] as const);
/**
 * The picture a user picked, from the lists in @parley/contract/avatars, so
 * the client, the API's validation and the database share one list. Adding an
 * id to a list is a generated migration (ALTER TYPE ... ADD VALUE); removing
 * one means moving its rows off it first, since Postgres can't drop a value.
 */
export const avatarGlyphEnum = pgEnum("avatar_glyph", AVATAR_GLYPHS);
export const avatarColorEnum = pgEnum("avatar_color", AVATAR_COLORS);

export const users = pgTable(
  "users",
  {
    // A WorkOS user id ("user_01..."), or a guest's ("guest_<uuid>").
    id: text("id").primaryKey(),

    // The picture they picked. Null until they pick one: they see the default
    // for their id (defaultAvatar) until then.
    avatarGlyph: avatarGlyphEnum("avatar_glyph"),
    avatarColor: avatarColorEnum("avatar_color"),

    // The name they picked to show as themselves; null until they pick one.
    // Not unique, and never filled in from their sign-in account.
    username: text("username"),

    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    // A glyph without a colour, or the reverse, isn't a picture.
    check(
      "users_avatar_whole",
      sql`(${table.avatarGlyph} is null) = (${table.avatarColor} is null)`,
    ),
    // The API trims it and refuses an empty or over-long one; this keeps any
    // other writer to the same rule.
    check(
      "users_username_length",
      sql`char_length(${table.username}) between 1 and ${sql.raw(String(USERNAME_MAX_LENGTH))}`,
    ),
  ],
).enableRLS();

/** Stored attachments that can be linked to one or more chat messages. */
export const Attachments = pgTable(
  "attachment_uploads",
  {
    attachmentId: text("attachment_upload_id").notNull().primaryKey(),
    kind: attachmentKindEnum("kind").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type"),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    signedUrl: text("signed_url"),
    signedUrlExpiresAt: timestamp("signed_url_expires_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("attachment_uploads_user_kind_created_idx").on(
      table.userId,
      table.kind,
      table.createdAt,
      table.attachmentId,
    ),
  ],
).enableRLS();

/** Transcription processing state for an audio attachment. */
export const AudioTranscriptionJobs = pgTable(
  "audio_transcription_jobs",
  {
    audioUploadId: text("audio_upload_id")
      .notNull()
      .primaryKey()
      .references(() => Attachments.attachmentId, {
        onDelete: "cascade",
      }),
    source: jobSourceEnum("source").notNull(),
    // The video a 'youtube' job transcribes; null for any other job. A
    // completed one's transcript is reused for the same video rather than
    // transcribed again.
    youtubeVideoId: text("youtube_video_id"),
    status: jobStatusEnum("status").notNull().default("queued"),
    error: text("error"),
    // RabbitMQ redelivers an unACKed message after its consumer connection closes,
    // but that worker may still finish its AI call after a network split. Every
    // claim replaces this fencing token, and terminal writes must still own it so
    // a disconnected worker cannot commit after its replacement has taken over.
    claimToken: uuid("claim_token"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    check(
      "audio_transcription_jobs_youtube_video",
      sql`(${table.source} = 'youtube') = (${table.youtubeVideoId} is not null)`,
    ),
    // findYoutubeTranscript: only a completed job has a transcript to reuse.
    index("audio_transcription_jobs_youtube_video_completed_idx")
      .on(table.youtubeVideoId)
      .where(sql`${table.status} = 'completed'`),
  ],
).enableRLS();

/**
 * A user's group of conversations, and the instructions each of its turns is
 * answered with.
 */
export const Projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    instructions: text("instructions").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),

    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (table) => [
    // findUserProjects: owner filter + the newest-first order it's served in.
    index("projects_user_created_idx").on(
      table.userId,
      table.createdAt,
      table.id,
    ),
  ],
).enableRLS();

/** Chat conversations owned by a user. */
export const Conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull().default(DEFAULT_CONVERSATION_TITLE),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),

    lastMessageId: uuid("last_message_id"),
    contextWindowMessageCount: integer("context_window_message_count")
      .default(0)
      .notNull(),
    activeTurnClaimToken: uuid("active_turn_claim_token"),
    // When the active turn was claimed, set with the token. Without it a
    // claim is only ever cleared by a clean release, so a process that dies
    // mid-turn — an ordinary deploy — leaves the conversation answering 409
    // forever. The claim is treated as expired past CLAIM_LEASE_MS.
    activeTurnClaimedAt: timestamp("active_turn_claimed_at", {
      withTimezone: true,
    }),

    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    // Null for a chat in no project. Deleting the project leaves its chats
    // in none.
    projectId: uuid("project_id").references(() => Projects.id, {
      onDelete: "set null",
    }),
  },
  (table) => [
    check(
      "conversations_turn_claim_whole",
      sql`(${table.activeTurnClaimToken} is null) = (${table.activeTurnClaimedAt} is null)`,
    ),
    // Deleting a project finds its chats through it, to take them out.
    index("conversations_project_idx").on(table.projectId),
    // findUserConversations: owner filter + the (updated_at, id) ordering the
    // list is served in.
    index("conversations_user_updated_idx").on(
      table.userId,
      table.updatedAt,
      table.id,
    ),
  ],
).enableRLS();

export const ChatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Which side of the chat wrote this row — mirrors the chat-completion API's
    // turn roles so history can be replayed to the model as-is.
    role: chatRoleEnum("role").notNull(),
    // Written once: an edit deletes the message and saves a new one. Each API
    // process caches it by id (src/memory/historyText.ts). A trigger
    // refuses any UPDATE to this table (drizzle/0004_immutable_messages.sql).
    content: text("content").notNull(),
    // Model that produced an assistant message; null for user messages.
    chosenModelId: text("chosen_model_id"),
    // An assistant reply someone stopped partway; its content is what came
    // before they did.
    stopped: boolean("stopped").default(false).notNull(),
    // The web pages an assistant message found or read, with the text of the
    // ones it read for the turns after it, and the ones it couldn't open.
    sources: jsonb("sources").$type<StoredSource[]>().default([]).notNull(),
    // What the model thought aloud before an assistant message, shown with it.
    // Never sent back to the model.
    reasoning: text("reasoning").default("").notNull(),
    // A user-role message Parley wrote rather than the user: the result of a
    // background tool call (AsyncToolCalls), named by the tool. Null for
    // everything the user wrote and every assistant message.
    toolResultOf: text("tool_result_of"),

    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),

    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => Conversations.id, { onDelete: "cascade" }),
  },
  (table) => [
    // The busiest read in the app: findConversationMessages (asc) and
    // findContextHistory (desc) both filter by conversation and order by
    // (created_at, role, id), fully covered here so neither scans nor sorts.
    index("chat_messages_conversation_created_idx").on(
      table.conversationId,
      table.createdAt,
      table.role,
      table.id,
    ),
  ],
).enableRLS();

export const ChatMessageAttachmentLinks = pgTable(
  "chat_message_attachments",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => ChatMessages.id, { onDelete: "cascade" }),
    attachmentId: text("attachment_upload_id")
      .notNull()
      .references(() => Attachments.attachmentId, {
        onDelete: "restrict",
      }),
    position: integer("position").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.messageId, table.attachmentId],
    }),
    uniqueIndex("chat_message_attachments_message_position_idx").on(
      table.messageId,
      table.position,
    ),
    index("chat_message_attachments_upload_idx").on(table.attachmentId),
  ],
).enableRLS();

/** Attachments reserved by a turn until it is persisted or fails. */
export const AttachmentTurnReservations = pgTable(
  "attachment_turn_reservations",
  {
    attachmentId: text("attachment_upload_id")
      .notNull()
      .references(() => Attachments.attachmentId, {
        onDelete: "cascade",
      }),
    claimToken: uuid("claim_token").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.attachmentId, table.claimToken],
    }),
    index("attachment_turn_reservations_claim_idx").on(table.claimToken),
  ],
).enableRLS();

/**
 * The transcript a completed job produced, out of the job row so it isn't
 * pulled by the job list. A row exists only while a valid transcript does — the
 * worker inserts it on completion, so its presence means "ready".
 *
 * - content: the text the model and the user read, with a timestamp at each
 *   paragraph, and who spoke it when more than one person does (transcriptText
 *   in @parley/server-kit/transcription/transcript).
 * - segments: what the transcriber heard, with when, and with who when
 *   Deepgram transcribed it.
 * - language: the BCP-47 tag of the language it's in ("de", "ar-JO"), as
 *   Deepgram detected it or the captions were labelled; null when neither
 *   named one.
 * - fromCaptions: it's a YouTube video's own captions, not its audio
 *   transcribed, so it's reused only for a request that takes captions.
 * - charCount lets a chat turn be budgeted without reading the body.
 */
export const TranscriptContents = pgTable("transcript_contents", {
  // The audio job this transcript belongs to (1:1).
  audioUploadId: text("audio_upload_id")
    .primaryKey()
    .references(() => AudioTranscriptionJobs.audioUploadId, {
      onDelete: "cascade",
    }),
  content: text("content").notNull(),
  segments: jsonb("segments").$type<TranscriptSegment[]>().notNull(),
  language: text("language"),
  fromCaptions: boolean("from_captions").notNull().default(false),
  charCount: integer("char_count").notNull(),
}).enableRLS();

/**
 * Every object the bucket holds or is about to hold, so what nothing uses any
 * more can be found and removed without asking storage what it contains.
 *
 * - pending: an upload URL was handed out; the upload isn't confirmed.
 * - confirmed: a row references the object.
 * - deleted: nothing references it any more; the object is due for removal.
 *
 * A row is removed once its object is gone from storage. The sweep removes
 * pending and deleted objects that outlive their grace period.
 *
 * user_id has no foreign key, on purpose: the storage key is built from it, so
 * the row has to outlive the user for their objects to still be removable.
 */
export const StorageLedger = pgTable(
  "storage_ledger",
  {
    uploadId: text("upload_id").primaryKey(),
    userId: text("user_id").notNull(),
    kind: storedObjectKindEnum("kind").notNull(),
    status: storageLedgerStatusEnum("status").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("storage_ledger_status_created_idx").on(
      table.status,
      table.createdAt,
    ),
  ],
).enableRLS();

/**
 * A tool call the model made that goes on in the background, like fetching a
 * video's captions. The reply that made it is saved, and once the work is
 * done the model is asked again with its result, as a new message in the chat.
 *
 * - pending: the work is going on.
 * - ready: it's done, and the model is due to be asked.
 * - resuming: an instance is asking it (resume_claimed_at says since when).
 * - resumed: the result and the model's answer are saved.
 * - failed: asking the model failed too many times.
 *
 * Deleting the reply that made the call, as an edit before it does, deletes
 * the call with it, so no result comes back into history that's gone.
 */
export const AsyncToolCalls = pgTable(
  "async_tool_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => Conversations.id, { onDelete: "cascade" }),
    // The reply the model made the call in. Hanging off a message makes the
    // row written-once, so its trigger tolerates only the columns below
    // that track the call (drizzle/0016_async_tool_calls_immutable.sql).
    messageId: uuid("message_id")
      .notNull()
      .references(() => ChatMessages.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    // What the work is (an AsyncKind, like "audioJob") and its id, which the
    // code that does it announces when it's done.
    kind: text("kind").notNull(),
    resourceId: text("resource_id").notNull(),
    // The turn's choices, so the model is asked again the way it was asked.
    tier: text("tier").$type<Tier>().notNull(),
    chosenModelId: text("chosen_model_id").notNull(),
    reasoningEffort: text("reasoning_effort").$type<ReasoningEffort>(),
    webSearch: boolean("web_search").notNull(),

    status: asyncToolCallStatusEnum("status").default("pending").notNull(),
    // How many times the model has been asked with the result.
    attempts: integer("attempts").default(0).notNull(),
    resumeClaimedAt: timestamp("resume_claimed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    // Finding the calls waiting on work that just finished.
    index("async_tool_calls_resource_idx").on(
      table.kind,
      table.resourceId,
      table.status,
    ),
    // The sweep: calls still pending or ready, oldest first.
    index("async_tool_calls_status_created_idx").on(
      table.status,
      table.createdAt,
    ),
  ],
).enableRLS();
