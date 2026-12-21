/**
 * A YouTube video's captions: `youtubeCaptions.<what>`. Supadata fetches them
 * (supadata.ts); outside this folder nothing knows that, so another service
 * replaces that one file. A small model then corrects them (cleanup.ts).
 */

export { ping, fetchCaptions } from "./supadata";
export { cleanCaptions } from "./cleanup";
export { CAPTIONS_MESSAGES, CaptionsError } from "./errors";
