import type {
  ChatModel,
  PermissionMode,
  ReasoningEffort,
  ReplyActivity,
  ToolApproval,
} from "@parley/contract";

/**
 * What every chat program the app can run (Claude Code, Codex) is driven
 * through. Each one's `*.adapter.ts` holds everything about talking to it, so
 * when one breaks after an update, that file is where to look; this one holds
 * only what they share.
 */

/** An image as a turn carries it: the file's bytes, base64-encoded. */
export type ChatImage = { mimeType: string; data: string };

export type ChatContentPart =
  { type: "text"; text: string } | ({ type: "image" } & ChatImage);

/** The message a turn answers: plain text, or parts when it carries images. */
export type NewMessage = string | ChatContentPart[];

/** The message's parts, in order. */
export function partsOf(message: NewMessage): ChatContentPart[] {
  return typeof message === "string"
    ? [{ type: "text", text: message }]
    : message;
}

/**
 * Where a reply left its program's own session. The program keeps the
 * conversation and decides what of it the model sees; the app only remembers
 * where each reply is in it.
 */
export type SessionPoint = {
  /** The program whose session it is, by the adapter's `name`. */
  program: string;
  /** The program's id for the session. */
  id: string;
  /** The program's id for the point in it this reply ended at. */
  at: string;
};

/** Where a turn picks its conversation up. */
export type ResumeFrom = {
  point: SessionPoint;
  /**
   * Continue from the point in a session of its own, leaving out what came
   * after: an edit, or a turn that was never saved. Otherwise the point is
   * where the session ends, and it simply goes on.
   */
  branch: boolean;
};

export type ChatReply = {
  text: string;
  /** Null when the program didn't say. */
  session: SessionPoint | null;
  /** The person stopped it, and the program recorded that in its session. */
  interrupted: boolean;
};

/** The program no longer has a conversation's session. */
export class SessionGoneError extends Error {
  constructor(readonly program: string) {
    super(
      `${program} no longer has this chat's session. Start a new chat to continue.`,
    );
    this.name = "SessionGoneError";
  }
}

/** How long a stopped program has to end its turn before it's killed. */
export const INTERRUPT_GRACE_MS = 5 * 1000; // 5 seconds

/**
 * Something a run wants the person's say on, as the approval card shows it.
 * Each adapter turns its program's own request into this.
 */
export type PermissionRequest = {
  /** The program asking, by the adapter's `name`. */
  program: string;
  toolName: string;
  /** Exactly what it would run or change. */
  detail: string;
  /** The program's own "don't ask again", when it offers one. */
  always: ToolApproval["always"];
  /**
   * What later runs in the conversation are handed if the person takes
   * `always`, for what lasts only as long as a terminal session would. The
   * adapter that made it is the only one that reads it.
   */
  carry: unknown[];
};

/** The person's answer, which the adapter turns back into its program's. */
export type PermissionAnswer =
  { decision: "allow" | "always" } | { decision: "deny"; message: string };

export type AskPermission = (
  request: PermissionRequest,
  /** Aborts when the program stops waiting for the answer. */
  signal: AbortSignal,
) => Promise<PermissionAnswer>;

/** One run's settings, as both adapters take them. */
export type ChatRunOptions = {
  /** Stops the turn, the way the person would in the program's own terminal. */
  abortSignal: AbortSignal;
  /** The session to go on with; a new one when undefined. */
  resumeFrom: ResumeFrom | undefined;
  /**
   * The chat's project instructions, added to the program's own for this
   * run; "" for none. Handed over every run, so an edit counts from the next.
   */
  instructions: string;
  onText: (text: string) => void | Promise<void>;
  /** A piece of the model's thinking, as the program shows it in a terminal. */
  onReasoning: (text: string) => void;
  /** The model started a web search or opened a page. */
  onActivity: (activity: ReplyActivity) => void;
  /** How hard the model thinks; left to the program when undefined. */
  effort: ReasoningEffort | undefined;
  /** Lets the model search the web, if it decides it needs to. */
  webSearch: boolean;
  /** Each page a search finds or reads, as the program describes it. */
  onSource: (url: unknown, title: unknown) => void;
  /** Asks the person about the run's prompts, which are refused without it. */
  askPermission: AskPermission | undefined;
  /** How freely the turn acts, beyond the person's own settings. */
  permissionMode: PermissionMode | undefined;
  /** What earlier runs in the conversation were allowed for the session. */
  carried: readonly unknown[];
};

/** A small job the app does for itself, like naming a conversation. */
type HelperRunOptions = {
  abortSignal: AbortSignal;
  effort: ReasoningEffort | undefined;
};

/** What a program offers, as it says when the app starts. */
export type ChatCatalog = {
  models: ChatModel[];
  /** The program's own default model, which a new chat starts on. */
  defaultModel: string;
  /** The quick model, and its least effort, for the app's own small jobs. */
  helper: { model: string; effort: ReasoningEffort | undefined };
};

export type ChatAdapter = {
  /** The program's name, as the person knows it. */
  name: string;
  /** Whether a model id is one of this program's. */
  serves: (modelId: string) => boolean;
  /**
   * Startup check and catalog: fails when the program can't be run or isn't
   * logged in, and otherwise resolves with the models it offers.
   */
  connect: () => Promise<ChatCatalog>;
  /**
   * The person's settings files for the program: when one changes, what it
   * offers may have, like the effort a model runs at.
   */
  settingsFiles: () => string[];
  /**
   * A chat turn, on the person's own setup of the program: their settings
   * decide what it may do. It's handed the new message and where the
   * conversation left off, never the conversation: what the model sees of
   * that, and when it's compacted, is the program's business.
   */
  chat: (
    model: string,
    message: NewMessage,
    options: ChatRunOptions,
  ) => Promise<ChatReply>;
  /** The program as a plain model, which can't act on what it's given. */
  helper: (
    model: string,
    instructions: string,
    prompt: string,
    options: HelperRunOptions,
  ) => Promise<string>;
};

/**
 * This server's own settings, which a command the program runs mustn't
 * inherit: under NODE_ENV=production, `npm install` skips dev packages, and
 * PORT would move the person's own dev server. ELECTRON_RUN_AS_NODE breaks any
 * Electron app.
 */
const SERVER_ONLY_ENV = [
  "ELECTRON_RUN_AS_NODE",
  "NODE_ENV",
  "PORT",
  "DATA_DIR",
  "CLIENT_DIR",
  "CLAUDE_PATH",
  "CODEX_PATH",
  "YT_DLP_PATH",
];

/** The environment a program runs in: the person's own, less this server's. */
export function programEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of SERVER_ONLY_ENV) delete env[name];
  return env;
}

/** One line of a program's JSON output, or nothing for one that isn't JSON. */
export function parseJsonLine<T>(line: string): T | undefined {
  try {
    return JSON.parse(line) as T;
  } catch {
    return undefined;
  }
}
