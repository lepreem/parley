import type { ReplyInProgress } from "@parley/contract";

/** Why a stopped reply's model call was aborted. */
export class ReplyStopped extends Error {
  constructor() {
    super("The reply was stopped");
    this.name = "ReplyStopped";
  }
}

/**
 * The replies this process is writing right now, keyed by conversation (with
 * its owner, on the cloud), so a reloaded page can see one is under way and
 * the stop button can reach it.
 *
 * Only this process's replies, like the event hub: a server running as several
 * instances would need the stop request to reach the one writing the reply.
 */
export function createRepliesInProgress() {
  const entries = new Map<
    string,
    { reply: ReplyInProgress; controller: AbortController }
  >();
  /** Waiting in `whenIdle` for the last entry to be removed. */
  const idleWaiters: (() => void)[] = [];
  /** Set once `stopAllAfter`'s time is up: a reply added after it is stopped too. */
  let stoppingAll = false;

  return {
    /**
     * Adds an entry for the reply to `content` (a background tool's result,
     * when `toolResultOf` names the tool). Call `remove` on it once the
     * reply is saved or failed; a later entry under the same key replaces this one.
     */
    add(key: string, content: string, toolResultOf?: string) {
      const entry = {
        reply: {
          content,
          assistantContent: "",
          ...(toolResultOf === undefined ? {} : { toolResultOf }),
        },
        controller: new AbortController(),
      };
      entries.set(key, entry);
      if (stoppingAll) entry.controller.abort(new ReplyStopped());

      return {
        /** Aborts when someone stops the reply. */
        signal: entry.controller.signal,
        get stopped() {
          return entry.controller.signal.aborted;
        },
        /** The reply so far. */
        get text() {
          return entry.reply.assistantContent;
        },
        append(delta: string) {
          entry.reply.assistantContent += delta;
        },
        remove() {
          if (entries.get(key) !== entry) return;
          entries.delete(key);
          if (entries.size > 0) return;
          for (const resolve of idleWaiters.splice(0)) resolve();
        },
      };
    },

    /** The reply being written under `key`, as it stands. */
    find(key: string): ReplyInProgress | null {
      const entry = entries.get(key);
      return entry ? { ...entry.reply } : null;
    },

    /** Stops the reply under `key`. False when there's none to stop. */
    stop(key: string) {
      const entry = entries.get(key);
      if (!entry) return false;
      entry.controller.abort(new ReplyStopped());
      return true;
    },

    /**
     * For shutdown: `ms` from now, stops every reply still being written, and
     * any started later, as the stop button would. Each is saved with what it
     * has so far and lets go of its conversation, where exiting mid-reply
     * would lose it and leave the conversation held.
     */
    stopAllAfter(ms: number) {
      const timer = setTimeout(() => {
        stoppingAll = true;
        for (const entry of entries.values()) {
          entry.controller.abort(new ReplyStopped());
        }
      }, ms);
      // Not a reason to keep the process running.
      timer.unref();
    },

    /** Resolves once no reply is being written: at once if none is. */
    whenIdle() {
      if (entries.size === 0) return Promise.resolve();
      return new Promise<void>((resolve) => idleWaiters.push(resolve));
    },
  };
}

type RepliesInProgress = ReturnType<typeof createRepliesInProgress>;
export type ReplyInProgressEntry = ReturnType<RepliesInProgress["add"]>;
