import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRepliesInProgress,
  ReplyStopped,
} from "@parley/server-kit/memory/repliesInProgress";

describe("createRepliesInProgress", () => {
  it("shows a reply as it's written, until its entry is removed", () => {
    const repliesInProgress = createRepliesInProgress();
    const entry = repliesInProgress.add("a", "Hi");
    entry.append("Hel");
    entry.append("lo");

    expect(repliesInProgress.find("a")).toEqual({
      content: "Hi",
      assistantContent: "Hello",
    });
    entry.remove();
    expect(repliesInProgress.find("a")).toBeNull();
  });

  it("aborts a stopped reply's signal", () => {
    const repliesInProgress = createRepliesInProgress();
    const entry = repliesInProgress.add("a", "Hi");

    expect(repliesInProgress.stop("a")).toBe(true);
    expect(entry.stopped).toBe(true);
    expect(entry.signal.reason).toBeInstanceOf(ReplyStopped);
  });

  it("has nothing to stop under a key with no reply", () => {
    const repliesInProgress = createRepliesInProgress();
    repliesInProgress.add("a", "Hi").remove();

    expect(repliesInProgress.stop("a")).toBe(false);
    expect(repliesInProgress.stop("b")).toBe(false);
  });

  it("leaves a newer reply under the same key when an older one is removed", () => {
    const repliesInProgress = createRepliesInProgress();
    const older = repliesInProgress.add("a", "first");
    repliesInProgress.add("a", "second");
    older.remove();

    expect(repliesInProgress.find("a")?.content).toBe("second");
  });

  describe("for shutdown", () => {
    afterEach(() => vi.useRealTimers());

    it("is idle at once with no reply being written", async () => {
      await expect(createRepliesInProgress().whenIdle()).resolves.toBe(
        undefined,
      );
    });

    it("is idle once the last reply's entry is removed", async () => {
      const repliesInProgress = createRepliesInProgress();
      const first = repliesInProgress.add("a", "Hi");
      const second = repliesInProgress.add("b", "Hi");
      let idle = false;
      void repliesInProgress.whenIdle().then(() => (idle = true));

      first.remove();
      await Promise.resolve();
      expect(idle).toBe(false);

      second.remove();
      await Promise.resolve();
      expect(idle).toBe(true);
    });

    it("stops the replies still being written when the time is up", () => {
      vi.useFakeTimers();
      const repliesInProgress = createRepliesInProgress();
      const finished = repliesInProgress.add("a", "Hi");
      const slow = repliesInProgress.add("b", "Hi");
      repliesInProgress.stopAllAfter(20_000);

      finished.remove();
      vi.advanceTimersByTime(19_999);
      expect(slow.stopped).toBe(false);

      vi.advanceTimersByTime(1);
      expect(slow.stopped).toBe(true);
      expect(slow.signal.reason).toBeInstanceOf(ReplyStopped);
      expect(finished.stopped).toBe(false);
    });

    // A request that was already being prepared when the time ran out.
    it("stops a reply added after the time is up", () => {
      vi.useFakeTimers();
      const repliesInProgress = createRepliesInProgress();
      repliesInProgress.stopAllAfter(20_000);
      vi.advanceTimersByTime(20_000);

      expect(repliesInProgress.add("a", "Hi").stopped).toBe(true);
    });
  });
});
