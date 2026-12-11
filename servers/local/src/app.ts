import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { HTTPException } from "hono/http-exception";
import { logger } from "@parley/server-kit/runtime/logger";
import { cors } from "hono/cors";
import { csrf } from "hono/csrf";
import { getApiEnv } from "./env";
import { jobsRouter } from "./routes/jobs.router";
import { uploadRouter } from "./routes/upload.router";
import { modelsRouter } from "./routes/models.router";
import { projectsRouter } from "./routes/projects.router";
import { conversationsRouter } from "./routes/conversations.router";
import { speechRouter } from "./routes/speech.router";
import { isAllowedOrigin } from "./allowedHosts";
import { EVERYONE, eventHub } from "./sse/hub";

import { verifyApiServices } from "./startup";

/**
 * The most any JSON request may send: a message is at most 50k characters.
 * Files come through the upload and dictation routes, which set their own.
 */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const OWN_LIMIT_PATHS = ["/upload/", "/speech/"];

export async function createApp() {
  const env = getApiEnv();
  const app = new Hono();
  // Who may ask at all is decided before a request gets here: see
  // forThisMachine and forPhone.
  // A page from another origin may call the API only if it's one the app
  // trusts: this machine's, which is Vite in development. Any other site's
  // JSON or DELETE is refused at the preflight. There are no cookies, so
  // nothing is sent with credentials.
  app.use(
    "*",
    cors({ origin: (origin) => (isAllowedOrigin(origin) ? origin : null) }),
  );
  // A form post goes without a preflight, so any site open in the browser
  // could forge an upload: those are refused unless they come from a page
  // the app trusts.
  app.use("*", csrf({ origin: isAllowedOrigin }));
  // The chat model catalog is ~50KB of JSON and every client downloads it;
  // gzip takes that to ~7KB. Streamed chat replies are left alone: hono skips
  // text/event-stream by content type, and streamSSE sets Transfer-Encoding,
  // which this middleware also treats as already-encoded. Both guarantees are
  // covered by tests, because buffering the reply stream would be invisible
  // here and obvious to every user.
  app.use("*", compress());
  // Without a limit a request body is read whole into memory, however large.
  const requestBodyLimit = bodyLimit({
    maxSize: MAX_REQUEST_BODY_BYTES,
    onError: (c) => c.json({ message: "Request body is too large" }, 413),
  });
  app.use("*", (c, next) =>
    OWN_LIMIT_PATHS.some((prefix) => c.req.path.startsWith(prefix))
      ? next()
      : requestBodyLimit(c, next),
  );

  // Every other answer the client gets is JSON with a `message`; an error no
  // handler caught is one too, and goes through the logger rather than
  // Hono's console.error. An HTTPException carries its own response.
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    logger.error("Unhandled request error", error, {
      method: c.req.method,
      path: c.req.path,
    });
    return c.json({ message: "Internal server error" }, 500);
  });

  await verifyApiServices();

  app.get("/health", (c) => c.json({ ok: true }));
  // Job updates, pushed to every client for as long as it holds this open.
  app.get("/events", (c) => eventHub.stream(c, EVERYONE));
  app.route("/upload", uploadRouter);
  app.route("/jobs", jobsRouter);
  app.route("/models", modelsRouter);
  app.route("/conversations", conversationsRouter);
  app.route("/projects", projectsRouter);
  app.route("/speech", speechRouter);

  // The built client, on the API's own origin. Under `bun run dev` it isn't
  // built and Vite serves it instead, proxying the API's paths here.
  const clientDir = path.resolve(env.CLIENT_DIR);
  const indexPath = path.join(clientDir, "index.html");
  if (existsSync(indexPath)) {
    // Vite names each file under /assets after a hash of its contents, so a
    // changed file arrives under a new name and a browser can keep these for
    // good. The page has no hash in its name, so a browser checks it every
    // time, or it would stay on the old page, and old assets, after an update.
    app.use("*", async (c, next) => {
      await next();
      if (!c.res.ok) return;
      if (c.req.path.startsWith("/assets/")) {
        c.header("Cache-Control", "public, max-age=31536000, immutable");
      } else if (c.res.headers.get("Content-Type")?.startsWith("text/html")) {
        c.header("Cache-Control", "no-cache");
      }
    });
    // The client's own routes are pages rather than files. Only those: any
    // other path is the API's, and one it doesn't have is a 404. Ahead of
    // the static files, which would answer the root with the unmarked page.
    const html = markServedByLocalServer(await readFile(indexPath, "utf8"));
    const page = (c: Context) => c.html(html);
    app.get("/", page);
    app.get("/index.html", page);
    app.get("/chat", page);
    app.get("/chat/*", page);
    // This computer's section, which is the only one a page served from here
    // can use.
    app.get("/local", page);
    app.get("/local/*", page);
    app.use("*", serveStatic({ root: clientDir }));
  }
  return app;
}

/**
 * Tells the page this server served it, so it calls this server on its own
 * origin. The client can't tell from the address: a phone reaches the page
 * by its Tailscale name, on Tailscale's port.
 */
function markServedByLocalServer(html: string): string {
  const head = /<head[^>]*>/i.exec(html);
  if (!head) throw new Error(`The built client's index.html has no <head>`);
  const at = head.index + head[0].length;
  return `${html.slice(0, at)}<meta name="parley-server" content="local" />${html.slice(at)}`;
}
