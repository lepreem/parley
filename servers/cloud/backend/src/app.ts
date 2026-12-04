import { existsSync } from "node:fs";
import path from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { logger } from "@parley/server-kit/runtime/logger";
import { getEnv } from "./env";
import { jobsRouter } from "./routes/jobs.router";
import { uploadRouter } from "./routes/upload.router";
import { authRouter } from "./routes/auth.router";
import { modelsRouter } from "./routes/models.router";
import { conversationsRouter } from "./routes/conversations.router";
import { projectsRouter } from "./routes/projects.router";
import { speechRouter } from "./routes/speech.router";
import { profileRouter } from "./routes/profile.router";
import { handleEvents } from "./controllers/events.controller";
import { requireAuth } from "./middleware/auth.middleware";
import * as agentTools from "./agentTools";
import { audioJobWork } from "./transcription/audioJobWork";

import { verifyApiServices } from "./startup";

const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
/** The one route a file comes through; it holds its body to its own limit. */
const DICTATION_PATH = "/speech/transcribe";

export async function createApp() {
  const env = getEnv();
  const app = new Hono();
  app.use("*", cors({ origin: env.CLIENT_URL, credentials: true }));
  // CORS only matters in development, where Vite serves the client from its
  // own port; in production the API serves it. A form post skips CORS
  // entirely (multipart/form-data is a safelisted content type), and the
  // SameSite=Lax session cookie already stays off another site's POST. This
  // rejects the form-style content types unless the Origin is the client, in
  // case a browser sends it anyway.
  app.use("*", csrf({ origin: env.CLIENT_URL }));
  // The chat model catalog is ~50KB of JSON and every client downloads it;
  // gzip takes that to ~7KB. Streamed chat replies are left alone: hono skips
  // text/event-stream by content type, and streamSSE sets Transfer-Encoding,
  // which this middleware also treats as already-encoded. Both guarantees are
  // covered by tests, because buffering the reply stream would be invisible
  // here and obvious to every user.
  app.use("*", compress());
  // Nothing else has a reason to send more: a message is at most 50k
  // characters, and files go straight to storage, never through here. Without
  // a limit a request body is read whole into memory, however large.
  const requestBodyLimit = bodyLimit({
    maxSize: MAX_REQUEST_BODY_BYTES,
    onError: (c) => c.json({ message: "Request body is too large" }, 413),
  });
  app.use("*", (c, next) =>
    c.req.path === DICTATION_PATH ? next() : requestBodyLimit(c, next),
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
  app.get("/events", requireAuth, ...handleEvents);
  app.route("/upload", uploadRouter);
  app.route("/auth", authRouter);
  app.route("/jobs", jobsRouter);
  app.route("/models", modelsRouter);
  app.route("/conversations", conversationsRouter);
  app.route("/projects", projectsRouter);
  app.route("/speech", speechRouter);
  app.route("/profile", profileRouter);
  // Every route is mounted by now, so the ones the model can call are found
  // under their full paths.
  agentTools.install(app, [audioJobWork]);

  // The built client, on the API's own origin, so the session cookie is
  // first-party. Under `bun run dev` it isn't built and Vite serves it.
  const clientDir = path.resolve(env.CLIENT_DIR);
  if (existsSync(path.join(clientDir, "index.html"))) {
    // Vite names each file under /assets after a hash of its contents, so a
    // changed file arrives under a new name and a browser can keep these for
    // good. The page has no hash in its name, so a browser checks it every
    // time, or it would stay on the old page, and old assets, after a deploy.
    app.use("*", async (c, next) => {
      await next();
      if (!c.res.ok) return;
      if (c.req.path.startsWith("/assets/")) {
        c.header("Cache-Control", "public, max-age=31536000, immutable");
      } else if (c.res.headers.get("Content-Type")?.startsWith("text/html")) {
        c.header("Cache-Control", "no-cache");
      }
    });
    // The image build leaves a Brotli and a gzip copy beside each script and
    // stylesheet (scripts/precompressClient.mjs), sent as they are; compress()
    // leaves a response that already has an encoding alone.
    app.use("*", serveStatic({ root: clientDir, precompressed: true }));
    // The client's own routes are pages rather than files. Only those: any
    // other path is the API's, and one it doesn't have is a 404.
    const page = serveStatic({ root: clientDir, path: "index.html" });
    app.get("/", page);
    app.get("/chat", page);
    app.get("/chat/*", page);
    app.get("/download", page);
    // Where "This computer" used to live; the client sends it to /download.
    app.get("/local", page);
    app.get("/local/*", page);
  }
  return app;
}
