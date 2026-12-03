/**
 * What goes over the wire between the client and either server: the cloud
 * one (servers/cloud) and the local one (servers/local). Both servers answer
 * in these shapes and the client reads them, so a change here fails the type
 * check of whichever side no longer matches.
 *
 * Types only, imported with `import type`: nothing here exists at runtime.
 * Timestamps are ISO 8601 strings.
 *
 * Request bodies are here too, and each server's validator is checked to take
 * every body the contract allows. Sign-in and the way a file gets uploaded
 * differ between the servers on purpose, so neither is here; what an upload
 * answers with is.
 */

/* ------------------------------------------------------------------ errors */

/** Every 4xx and 5xx answer with a body. */
export type ErrorBody = { message: string };

/* ----------------------------------------------------------- conversations */

export type Conversation = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /**
   * The project it's in, or null for none. Absent from a server without
   * projects: the local one, for now.
   */
  projectId?: string | null;
};

/** GET /conversations, most recently active first. */
export type ConversationsResponse = { conversations: Conversation[] };

/** POST /conversations. Without a title, the server picks one. */
export type CreateConversationBody = { conversationTitle?: string };

/** PATCH /conversations/:conversationId */
export type RenameConversationBody = { conversationTitle: string };

/* ---------------------------------------------------------------- projects */

// Only the cloud server has projects, for now.

/**
 * A group of conversations, and instructions every one of them is answered
 * with.
 */
export type Project = {
  id: string;
  name: string;
  /** Sent to the model with each turn of the project's chats; may be empty. */
  instructions: string;
  createdAt: string;
  updatedAt: string;
};

/** GET /projects, most recently made first. */
export type ProjectsResponse = { projects: Project[] };

/** POST /projects */
export type CreateProjectBody = { name: string; instructions?: string };

/** PATCH /projects/:projectId: whichever of these change. */
export type UpdateProjectBody = { name?: string; instructions?: string };

/** POST /conversations on a server with projects: a new chat in a project. */
export type CreateProjectConversationBody = CreateConversationBody & {
  projectId?: string;
};

/** PUT /conversations/:conversationId/project: into a project, or out (null). */
export type MoveConversationBody = { projectId: string | null };

/* ---------------------------------------------------------------- messages */

/** An image a user turn carried. */
export type MessageImage = {
  imageUploadId: string;
  fileName: string;
  mimeType: string;
  size: number;
  /**
   * Where the image is: a signed link from the cloud server, or a path
   * relative to the local server, which may be reached by more than one name.
   */
  url: string;
};

/** A transcript a user turn was sent with, in the order it was attached. */
export type MessageTranscript = {
  audioUploadId: string;
  fileName: string;
  source: JobSource;
};

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  chosenModelId: string | null;
  conversationId: string;
  createdAt: string;
  attachments: MessageImage[]; // rename to imageAttachments
  transcriptAttachments: MessageTranscript[];
  /** An assistant reply someone stopped before it finished. */
  stopped: boolean;
  /**
   * A user-role message Parley wrote, not the user: the result of a tool the
   * model ran in the background, by the tool's name.
   */
  toolResultOf?: string;
  /**
   * The web pages the model found or read for this reply, and the ones it
   * tried to open and couldn't; empty when it didn't use the web.
   */
  sources: MessageSource[];
  /**
   * What the model thought before it answered, as it showed it: its own
   * reasoning, or a summary of it. Empty when it didn't think aloud; left out
   * by a server that doesn't keep it.
   */
  reasoning?: string;
};

export type MessageSource = {
  url: string;
  title: string;
  /** The model tried to open this page and couldn't. */
  unread?: true;
};

/** What a reply is doing on the web before its next words. */
export type ReplyActivity = "searching" | "reading";

/**
 * A turn the server is answering right now. Neither message is stored until
 * the reply finishes, so this is the only place either shows up meanwhile.
 */
export type ReplyInProgress = {
  /** The message being answered, as the user wrote it. */
  content: string;
  /** The reply so far. */
  assistantContent: string;
  /** The message is a background tool's result: see ChatMessage. */
  toolResultOf?: string;
};

/** GET /conversations/:conversationId/messages, oldest first. */
export type MessagesResponse = {
  lastMessageId: string | null;
  messages: ChatMessage[];
  /**
   * Set while a turn is being answered. Its messages join `messages` once
   * it's saved, and the server sends `replyFinished` then.
   */
  replyInProgress: ReplyInProgress | null;
};

export type MessageAttachmentInput =
  | { type: "image"; imageUploadId: string }
  | { type: "transcript"; audioUploadId: string };

/**
 * POST /conversations/:conversationId/messages, and PATCH on a message to
 * edit it and answer again.
 */
export type SendMessageBody = {
  messageContent: string;
  chosenModelId: string;
  attachments: MessageAttachmentInput[];
  /** The conversation's head as the client last saw it. */
  lastMessageId: string | null;
  /**
   * How hard the model thinks: one of its `reasoning.efforts`. Left out, it
   * thinks as hard as it does by default.
   */
  reasoningEffort?: ReasoningEffort;
  /** Lets the model use the web, if it decides it needs to. */
  webSearch?: boolean;
};

/** One timed step of a turn, in milliseconds from the turn's start. */
export type TurnStep = {
  operation: string;
  /** How many steps it ran inside: 0 for one the turn itself ran. */
  depth: number;
  startOffsetMs: number;
  durationMs: number;
};

/**
 * How one turn went. Times are milliseconds from the turn's start, which is
 * after sign-in and the request's checks.
 */
export type TurnStats = {
  /** Every timed step, by when it started, each followed by its own steps. */
  steps: TurnStep[];
  modelStartedAfterMs: number;
  /** Null when the model finished without writing anything. */
  firstTokenAfterMs: number | null;
  modelFinishedAfterMs: number;
  /** Until the turn was saved. */
  totalMs: number;
  context: {
    /** Past messages the history read returned. */
    historyReadMessages: number;
    /** Of those, how many the server already held the text of. */
    historyCachedMessages: number;
    /** Past messages that fit, and went into the prompt. */
    historyMessages: number;
    /** Characters those carried, transcripts included. */
    historyChars: number;
    newTurnChars: number;
    /**
     * Pages past replies read, sent again with the messages they answered,
     * and the characters they took. A server that doesn't keep pages leaves
     * them out.
     */
    pages?: number;
    pageChars?: number;
    maxChars: number;
    maxHistoryMessages: number;
  };
};

/**
 * The server-sent events a reply streams back, by event name: pieces of the
 * answer, then either done or error.
 */
export type ReplyStreamEvents = {
  delta: { delta: string };
  /**
   * The model is calling one of Parley's own routes for the user: renaming a
   * chat, making a project. Whatever it changes, the client's copy of it is
   * stale from now on. Only the cloud server sends it, for now.
   */
  toolCall: { name: string };
  /**
   * The model has started a search or opened a page. It lasts until the next
   * `delta` or `reasoning`. A server that can't tell never sends it.
   */
  activity: { activity: ReplyActivity };
  /**
   * A piece of what the model is thinking: its own reasoning, or a summary of
   * it. Shown while the answer hasn't started, then kept with the message. A
   * server or model that doesn't think aloud never sends it.
   */
  reasoning: { delta: string };
  /**
   * The turn is saved. `stopped` when it was stopped partway. `stats` is how
   * the turn went, for anyone curious; a server that doesn't time its turns
   * leaves it out.
   */
  done: {
    lastMessageId: string;
    stopped: boolean;
    sources: MessageSource[];
    stats?: TurnStats;
  };
  /** Stopped before any of the reply came, so nothing was saved. */
  cancelled: Record<string, never>;
  error: ErrorBody;
};

/* ---------------------------------------------------------- tool approvals */

/**
 * How freely the local server's Claude Code acts on a turn, beyond the person's
 * own settings: Claude Code's permission modes of those names. Left out, their
 * settings decide.
 */
export type PermissionMode = "acceptEdits" | "bypassPermissions";

/** What the local server takes for a turn, which the cloud doesn't. */
export type LocalSendMessageBody = SendMessageBody & {
  permissionMode?: PermissionMode;
};

/**
 * Something Claude Code or Codex wants to do that the person's settings say to ask about
 * (local server only). `detail` is exactly what it would run or send.
 * `always` is Claude Code's own "don't ask again", when it offers one: the
 * rules it would add to their settings, or the mode it would switch to.
 *
 * GET /conversations/:conversationId/tool-approvals lists a conversation's as
 * ToolApproval[].
 */
export type ToolApproval = {
  id: string;
  /** The program asking: Claude Code or Codex. */
  program: string;
  toolName: string;
  detail: string;
  always: {
    label: string;
    rules: string[];
    mode: PermissionMode | null;
  } | null;
};

/**
 * Allow once, allow and don't ask again (`always`), allow everything for the
 * rest of the reply, or refuse.
 */
export type ToolApprovalChoice = "allow" | "always" | "allowAll" | "deny";

/** POST /conversations/:conversationId/tool-approvals/:toolApprovalId */
export type AnswerToolApprovalBody = { answer: ToolApprovalChoice };

/* ------------------------------------------------------------------ models */

/** A chat model, whichever provider serves it. */
export type ChatModel = {
  id: string;
  /** Its own name, without the provider's: "Claude Sonnet 5.5". */
  name: string;
  /**
   * Who it comes from, as the picker groups it: the company that makes it
   * ("Anthropic"), or the program on this computer that runs it ("Codex").
   */
  provider: string;
  /** The longest prompt it takes, in tokens, when known. */
  contextTokens: number | null;
  /** The most it can write in one go, thinking included, when known. */
  maxOutputTokens: number | null;
  /** Whether a turn may carry images. */
  acceptsImages: boolean;
  /** The day the provider listed it, as YYYY-MM-DD, when known. */
  released: string | null;
  /**
   * Other ids that name it: OpenRouter's "~anthropic/claude-sonnet-latest"
   * follows the family's newest model, so config can name a model without
   * naming a version.
   */
  aliases: string[];
  /**
   * When it's archived for a newer model from its provider that costs no
   * more and does as much, that model's id.
   */
  replacedBy: string | null;
  /** The day the provider may retire it, as YYYY-MM-DD, if it's announced. */
  retires: string | null;
  /**
   * What it charges, or null when that isn't a price per token: a router
   * whose price depends on the model it picks, or a subscription.
   */
  pricing: ModelPricing | null;
  /** How hard it can be asked to think, or null when that isn't a choice. */
  reasoning: ModelReasoning | null;
  /** Whether a turn may let it use the web. */
  searchesWeb: boolean;
  /**
   * Whether a reply on it can run tools on the person's computer, stopping to
   * ask them first where their settings say to, as Claude Code and Codex do.
   * Such a model takes a permission mode with each message.
   */
  asksPermission: boolean;
};

export type ReasoningEffort =
  "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ModelReasoning = {
  /** The levels it offers, least thinking first. */
  efforts: ReasoningEffort[];
  /**
   * The level it uses when none is chosen, when known: the provider's, or
   * what the person's own settings for the program that runs it say.
   */
  defaultEffort: ReasoningEffort | null;
};

/** A chat model's price, in US dollars per million tokens. */
export type ModelPricing = {
  inputPerMillionTokens: number;
  outputPerMillionTokens: number;
};

/** GET /models/chat */
export type ChatModelsResponse = {
  models: ChatModel[];
  /** The model a new chat starts on, by id or alias, when it's offered. */
  defaultModelId: string | null;
  /**
   * Models the picker lists first, in this order, by id or alias. Ones that
   * aren't offered are skipped.
   */
  recommendedModelIds: string[];
};

/* -------------------------------------------------------------------- jobs */

export type JobStatus = "queued" | "processing" | "completed" | "failed";
export type JobSource = "audio" | "video" | "youtube";

/** GET /jobs/:audioUploadId */
export type Job = {
  audioUploadId: string;
  fileName: string;
  source: JobSource;
  status: JobStatus;
  /** Only once the job has completed. */
  transcript: string | null;
  /** How long the recording runs, in seconds; null until it's transcribed. */
  durationSeconds: number | null;
  error: string | null;
  /** The video a YouTube job was made from, which the client plays; null otherwise. */
  youtubeVideoId: string | null;
};

/**
 * GET /jobs/transcribe/:audioUploadId/audio: where to fetch the job's audio
 * from, or null when the server no longer has it. The cloud keeps it for a
 * while after the job finishes and then removes it (a YouTube job's sooner),
 * leaving the client's own copy, if it made one. The URL is a signed link from
 * the cloud server, or a path relative to the local server.
 */
export type JobAudio = { url: string | null };

/** A job as the history list shows it, without its transcript. */
export type JobSummary = {
  audioUploadId: string;
  fileName: string;
  source: JobSource;
  status: JobStatus;
  createdAt: string;
  error: string | null;
};

/** GET /jobs, newest first. */
export type JobsPage = {
  jobs: JobSummary[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  nextCursor: string | null;
};

/* ----------------------------------------------------------------- uploads */

/** What an image upload answers with, once the image is stored. */
export type UploadedImage = MessageImage;

/** What an audio upload answers with, once its transcription is queued. */
export type UploadedAudio = {
  audioUploadId: string;
  fileName: string;
  size: number;
  mimeType: string;
  source: "audio" | "video";
};

/** POST /upload/youtube. The server picks the transcription model itself. */
export type QueueYoutubeBody = {
  youtubeUrl: string;
  /** Use the video's own captions instead of transcribing, when it has them. */
  useCaptionsIfAvailable?: boolean;
};

/** What POST /upload/youtube answers with, once the fetch is queued. */
export type QueuedYoutube = {
  audioUploadId: string;
  source: "youtube";
  url: string;
};

/* ------------------------------------------------------------------ events */

/**
 * GET /events: what the servers push on the stream the browser holds open,
 * by event name. The cloud sends a user their own jobs' events; the local
 * server sends everyone everything.
 */
export type ServerEvents = {
  /** A job changed; refetch it. */
  jobUpdated: { audioUploadId: string };
  /**
   * The server started a reply nobody sent a message for: the model's
   * answer to a background tool's result. `replyFinished` follows.
   */
  replyStarted: { conversationId: string; toolResultOf: string };
  /** A reply finished, was stopped or failed; refetch the conversation. */
  replyFinished: { conversationId: string };
  /** What a conversation's reply is waiting for the person to answer, now. */
  toolApprovalsChanged: { conversationId: string; approvals: ToolApproval[] };
  /**
   * The chat models changed, as when the person changed a program's
   * settings; refetch them.
   */
  chatModelsChanged: Record<string, never>;
};

/** POST /speech/transcribe: what was said; empty if nothing was. */
export type DictatedSpeech = { text: string };
