import type { Server } from "node:http";

/** How often to drop the connections that have gone idle since the last look. */
const IDLE_SWEEP_MS = 250;

/**
 * Stops the server taking requests, and resolves once every request it
 * already had has been answered.
 *
 * `server.close()` alone waits for connections, not requests. It drops the
 * idle ones when it's called, but a connection that was mid-request then
 * stays open after its response ends, idle, until the keep-alive timeout:
 * over a minute behind a proxy that reuses its connections, which is longer
 * than a shutdown is given. So they're dropped as they go idle.
 */
export function closeServer(
  server: Pick<Server, "close" | "closeIdleConnections">,
): Promise<void> {
  return new Promise((resolve) => {
    const sweep = setInterval(
      () => server.closeIdleConnections(),
      IDLE_SWEEP_MS,
    );
    server.close(() => {
      clearInterval(sweep);
      resolve();
    });
  });
}
