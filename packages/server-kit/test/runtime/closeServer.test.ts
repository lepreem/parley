import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { closeServer } from "@parley/server-kit/runtime/closeServer";

/** Long enough that a close waiting on it would fail the test's timeout. */
const KEEP_ALIVE_TIMEOUT_MS = 60_000;

describe("closeServer", () => {
  let agent: http.Agent;

  afterEach(() => agent.destroy());

  /** A server whose one request is answered when the test says so. */
  async function serverWithRequestInFlight() {
    let answer = () => {};
    const server = http.createServer((_req, res) => {
      answer = () => res.end("done");
      res.writeHead(200);
      res.write("started");
    });
    server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;

    // Keep-alive, as a proxy's connections to the server are.
    agent = new http.Agent({ keepAlive: true });
    let started = () => {};
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    const body = new Promise<string>((resolve) => {
      http.get({ port, agent }, (res) => {
        let text = "";
        res.on("data", (chunk) => {
          text += chunk;
          // The request is in flight once its response has started.
          started();
        });
        res.on("end", () => resolve(text));
      });
    });
    await inFlight;

    return { server, port, body, answer: () => answer() };
  }

  it("lets a request in flight finish, then closes without waiting out keep-alive", async () => {
    const { server, body, answer } = await serverWithRequestInFlight();

    let closed = false;
    const closing = closeServer(server).then(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(closed).toBe(false);

    answer();
    expect(await body).toBe("starteddone");
    await closing;
    expect(closed).toBe(true);
  }, 5_000);

  it("takes no new connections once closing", async () => {
    const { server, port, answer } = await serverWithRequestInFlight();
    const closing = closeServer(server);

    const refused = await new Promise<boolean>((resolve) => {
      http
        .get({ port, agent: false }, () => resolve(false))
        .on("error", () => resolve(true));
    });
    expect(refused).toBe(true);

    answer();
    await closing;
  }, 5_000);
});
