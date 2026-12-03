import * as agentTools from "../agentTools";
import * as turns from "../chat/turn";

/**
 * Answers the background tool results the queue didn't bring
 * (agentTools/asyncWork.ts): work whose news was lost, and calls handed back
 * because the chat was busy or the model failed.
 */
export async function run() {
  await turns.resumeCalls(await agentTools.sweepCalls());
}

/**
 * Every 30 seconds: a result that found the chat busy waits this long, so
 * it's short, and a sweep with nothing due is two small reads.
 */
export const intervalMs = 30 * 1000;
