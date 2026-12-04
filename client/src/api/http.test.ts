import { afterEach, describe, expect, it, vi } from "vitest";

// Its module reads the page at import; refreshing isn't what's tested here.
vi.mock("./session", () => ({
  refreshSession: vi.fn(async () => false),
  refreshInFlight: vi.fn(() => undefined),
}));

import { apiFetch, sendRouted } from "./http";
import type { Server } from "./server";

const cloud = {
  id: "cloud",
  baseUrl: "https://parley.test",
  signIn: "session",
} as Server;

const answer = (status: number) =>
  new Response(JSON.stringify({ message: `status ${status}` }), { status });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sendRouted", () => {
  it("sends a misdirected request once more, now its cookie is right", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(answer(421))
      .mockResolvedValueOnce(answer(200));

    expect((await sendRouted(send)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("sends only once when the first answer isn't a 421", async () => {
    const send = vi.fn().mockResolvedValue(answer(200));

    await sendRouted(send);
    expect(send).toHaveBeenCalledOnce();
  });

  it("gives up after the second try, so a stuck cookie can't loop", async () => {
    const send = vi.fn().mockResolvedValue(answer(421));

    expect((await sendRouted(send)).status).toBe(421);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("apiFetch", () => {
  it("resends a misdirected request to the cloud", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(answer(421))
      .mockResolvedValueOnce(answer(200));
    vi.stubGlobal("fetch", fetch);

    const response = await apiFetch(cloud, "/conversations");
    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
