import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/db", async () =>
  (await import("../helpers/inMemoryDb")).inMemoryDbModule(),
);

import { createApp } from "../../src/app";
import { originHeaders } from "../helpers/headers";

describe("a request body", () => {
  it("is turned away past 1 MB, with a message", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/conversations", {
      method: "POST",
      headers: { ...originHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ conversationTitle: "x".repeat(1024 * 1024) }),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ message: "Request body is too large" });
  });
});

describe("an error no handler caught", () => {
  it("answers as JSON with a message", async () => {
    const app = await createApp();
    app.get("/boom", () => {
      throw new Error("kaboom");
    });

    const res = await app.request("http://localhost/boom", {
      headers: originHeaders(),
    });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ message: "Internal server error" });
  });
});
