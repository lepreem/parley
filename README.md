# Parley

[![Powered by Supadata](https://supadata.ai/badge/powered-by-supadata-light.svg)](https://supadata.ai/r/F1BZCP8F)

Chat with Claude about audio, video, YouTube videos and images. It comes in
two parts, sharing one client (`client/`) and a wire contract
(`packages/contract/`): the hosted app, documented in
[`servers/cloud/README.md`](servers/cloud/README.md), and a server you run on
your own machine (`servers/local/`), which this README is about. On your
machine, chat goes through your own Claude Code or Codex and audio is
transcribed locally with Whisper, so nothing needs an API key.

To use Parley on your computer, download the
[desktop app](https://github.com/lepreem/parley/releases/latest) for macOS,
Windows or Linux; [`desktop/`](desktop/README.md) is its code. The rest of this
README is for running the server from source.

## Who runs what

An import says whose code it is:

| Import                   | Lives in               | Run by                               |
| ------------------------ | ---------------------- | ------------------------------------ |
| `@parley/contract`       | `packages/contract/`   | the client and both servers          |
| `@parley/server-kit/...` | `packages/server-kit/` | both servers, never the client       |
| a relative path          | the folder you're in   | only that server, or only the client |

The two servers never import from each other.

## What you need

- **Node and [Bun](https://bun.sh)**, to install and start it. Bun only
  installs the packages and runs the scripts; the app runs on Node. The rest
  of the toolchain (Node 22 and yt-dlp, pinned in `mise.toml` and
  `servers/local/mise.toml`) comes through [mise](https://mise.jdx.dev), which
  `bun install` brings along: the root's scripts install those on first run
  and run the app with them.
- **Claude Code or Codex, logged in.** For Claude Code, run `claude` once and
  sign in; for [Codex](https://developers.openai.com/codex), run `codex login`
  and sign in with ChatGPT. Chat uses your Claude or ChatGPT plan, so it counts
  against that plan's limits; check Anthropic's or OpenAI's terms for your use.
  The model picker lists the models of each one that's logged in when the app
  starts, so restart it after signing in.

## Run it

```sh
bun install         # installs the client's and both servers' dependencies too
bun run start:local # builds the client and the local server, then serves both
```

Then open <http://127.0.0.1:3002>.

The app refuses to start if it can't run ffmpeg, Whisper or yt-dlp, or
neither Claude Code nor Codex, and says which. Whisper (whisper.cpp) and ffmpeg come with
`bun install`, built for your platform. Start it from the repo root rather
than running `servers/local/` directly: that's what puts yt-dlp on its PATH.
The first transcription downloads its Whisper model (`small`, about 470 MB);
later ones start straight away. The mic button in the message box dictates
with the same model: what you say comes back as text to edit before sending,
and the recording isn't kept. Before it comes back, Claude Code's Haiku (or a
small Codex model) takes out filler words and stumbles and fixes the
punctuation; if that fails, you get the text as Whisper heard it.

## Where things live

Everything the app keeps is in `~/.parley`: the database, uploaded files
and Whisper models. Delete the folder to start over. To change it, or the
port, copy `servers/local/.env.example` to `servers/local/.env`.

The app listens on 127.0.0.1 only and answers requests from this machine
only, so other devices on your network, and other sites open in your browser,
can't reach it.

## Use it from your phone

In the desktop app, choose **Use from your phone** in the sidebar and turn it
on. You'll need [Tailscale](https://tailscale.com) on the computer and on the
phone, signed in to the same account; the window walks you through it and shows
a QR code to scan. It works from any network for as long as the computer is
awake and the app is open, only your own Tailscale account gets in, and it comes
back by itself the next time you open the app, until you turn it off.

Running from source, do by hand what the app does:

1. Put the app behind Tailscale:

   ```sh
   tailscale serve --bg 3002
   ```

   It prints the app's new address, like `https://macbook.tail1234.ts.net`.
   The first time, Tailscale asks you to turn on HTTPS for your tailnet.

2. Tell the app that name, in `servers/local/.env`, and restart it:

   ```sh
   ALLOWED_HOSTS=macbook.tail1234.ts.net
   ```

3. Open the address on your phone.

This way, every device on your tailnet can reach it, at home or away; the app
itself still listens on 127.0.0.1 only. `tailscale serve reset` takes it off
again.

## Developing

```sh
bun run dev:local           # the local server on :3002, restarting on changes
bun run --cwd client dev # the client with hot reload on :5173
```

Open <http://localhost:5173/local>. `servers/local/ARCHITECTURE.md` describes
how the local server fits together; `bun run test` in `servers/local/` runs its
tests. Its debugger listens on 9231 (`chrome://inspect`).
