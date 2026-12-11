/**
 * Limits both servers enforce and the client applies as you type, so an input
 * stops where the server would reject it.
 */

/** A conversation's title, after trimming. */
export const MAX_TITLE_LENGTH = 200;

/** How long one dictated message can run: the client stops recording here. */
export const MAX_DICTATION_SECONDS = 5 * 60;

/**
 * The most a dictated recording can weigh, in bytes. Five minutes at the
 * highest rate a browser's recorder is likely to pick fits well inside it.
 */
export const MAX_DICTATION_BYTES = 10 * 1024 * 1024;

/** A project's name, after trimming. */
export const MAX_PROJECT_NAME_LENGTH = 100;

/** A project's instructions. They go with every turn of its chats. */
export const MAX_PROJECT_INSTRUCTIONS_LENGTH = 8_000;

/** How many projects one account can have. */
export const MAX_PROJECTS = 10;

/**
 * How many messages a cloud turn's prompt holds, the new one included. The
 * client counts the same window when it works out which models can serve the
 * next turn, since replayed images and text count against the model too.
 */
export const MAX_CONTEXT_MESSAGES = 50;
