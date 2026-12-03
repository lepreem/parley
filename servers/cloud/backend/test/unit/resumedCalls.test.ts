import { beforeEach, describe, expect, it, vi } from "vitest";

type ResumedCalls = typeof import("../../src/memory/resumedCalls");
let resumedCalls: ResumedCalls;

beforeEach(async () => {
  vi.resetModules();
  resumedCalls = await import("../../src/memory/resumedCalls");
});

describe("stopping", () => {
  it("waits for a result being answered", async () => {
    let finish = () => {};
    const answered = resumedCalls.answer(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    let stopped = false;
    const stopping = resumedCalls.stop().then(() => (stopped = true));

    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);

    finish();
    await Promise.all([answered, stopping]);
    expect(stopped).toBe(true);
  });

  it("starts no more: their calls aren't claimed", async () => {
    await resumedCalls.stop();
    const answer = vi.fn(async () => {});

    await resumedCalls.answer(answer);

    expect(answer).not.toHaveBeenCalled();
  });

  it("isn't held up by one that fails, whose caller still hears why", async () => {
    const answered = resumedCalls.answer(async () => {
      throw new Error("database unavailable");
    });
    const heard = expect(answered).rejects.toThrow("database unavailable");

    await resumedCalls.stop();
    await heard;
  });
});
