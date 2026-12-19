# Backend architecture

A monolith. Everything under `servers/local/` is a single package
(`@parley/local`) that runs as one process, `api`: the HTTP service
clients talk to, with job updates pushed over server-sent events (`GET
/events`), which also fetches YouTube videos and runs
transcription off in-memory queues. It keeps its data in SQLite, in one file under `DATA_DIR`. Migrations in `drizzle/` are
applied at startup. Statements and transactions run one at a time, in order
(`src/db/connect.ts` says why), so work inside a transaction goes through
its own handle, never `db`.

## Attachment vocabulary

- **Attachment** is the stored database object. Use **upload** for uploading operations.
- **Linked / unlinked** describes whether a saved message references an attachment. Use **link / unlink** for changing that relationship.
- **Reserved / unreserved** describes whether an active turn reservation protects an attachment. Use **reserve / release** for changing that protection.
- Linking and reservation are independent. Deletion requires an attachment that is both **unlinked and unreserved**. Spell out both states in deletion helpers.

Backend TypeScript uses `Attachments`, `attachmentId`, and `ChatMessageAttachmentLinks`.
Physical SQL names and API fields such as `imageUploadId` and `audioUploadId` retain their existing names.

## Files

Uploaded images and audio, and the audio a YouTube fetch downloads, are files
under `DATA_DIR` (`src/files.ts`): `images/<uploadId>` and
`audios/<uploadId>`. An upload arrives as a multipart form and is written
before its row, so a row never points at a missing file; a deletion removes the
row first, then the file. Whatever a crash leaves between the two, and audio a
YouTube fetch writes for a job deleted while it ran, is a file no row uses:
startup removes those before anything else runs.

A job's audio stays as long as the job does. The client plays it from the
path `GET /jobs/transcribe/:audioUploadId/audio` answers with,
`/jobs/transcribe/:audioUploadId/audio/file`, or from its own copy in the
browser, and plays a YouTube job's video from YouTube.

The client reads an image from `GET /upload/image/:imageUploadId`. The model is
handed it inline, base64-encoded in the prompt (`chatImageInput`).

## Chat

Chat runs on the user's own coding agent: Claude Code, Codex, or both,
whichever is installed and logged in. Each has an adapter in `src/ai/chat/` that
holds everything about talking to it, so when one breaks after an update, its
file is where to look:

- `claudeCode.adapter.ts`: each turn is one `claude --print` run, its prompts
  taken over the run's own input and output (`--permission-prompt-tool stdio`),
  as Anthropic's Agent SDK does. `CLAUDE_PATH` names the program when it isn't
  on PATH.
- `codex.adapter.ts`: each turn is one `codex app-server` run, spoken to in
  JSON-RPC over stdin and stdout. Its protocol is marked experimental by
  OpenAI, so a Codex update can break it. `CODEX_PATH` names the program.

`chatAdapter.ts` is what they share, and `ai_chat_client.ts` picks the adapter
by model id: Codex's are prefixed `codex/`, keeping them apart from Claude
Code's aliases (`opus`, `sonnet`, `haiku`, which follow the newest of each
family).

Either way a turn runs from the home folder on the user's own setup: their
settings, permissions, instructions files, MCP servers and hooks decide what it
can do, as in their terminal. The app adds only which session to go on with
and what the person picked for that message: model, effort, web
search, and how freely it may act (the picker under the message box: their own
settings, allow edits, or allow all; for Codex those are its own config, the
`workspace-write` sandbox, and no approvals with full access).

When their settings say to ask, the program's request becomes an approval card
in the chat (`src/memory/toolApprovals.ts`), which waits for as long as the
reply runs. Each adapter turns its program's request into the card and the
person's answer back into the program's: Claude Code's "don't ask again" is its
own suggestion, saved to its settings; Codex's is the rule it proposes, or this
command for the rest of the chat. What a terminal keeps for the session, the
app hands to the conversation's later runs (`carry`), since each message is a
run of its own.

The program owns the conversation. A chat is one Claude Code session or one
Codex thread, kept by the program where it keeps the person's own: an adapter
is handed the new message and where its last reply left that session
(`resumeFrom`), never the conversation it already holds, so the app has no say in what the model
sees of it or when it's compacted. What the app saves is for showing on screen,
and each assistant message carries its place in the session
(`chat_messages.session`).

- **The next message** goes on with the session where it ends.
- **An edit** branches from the reply before the edited message, in a session of
  its own. So does the turn after one that was never saved (failed, or stopped
  before any text), since the session still holds it:
  `conversations.session_at_head` says whether the session ends at the last
  saved reply. Claude Code branches with `--resume-session-at`, which its help
  doesn't list; Codex with `thread/fork`.
- **A project's instructions** are added to the program's own on every run:
  Claude Code's `--append-system-prompt`, Codex's `developerInstructions`. They
  aren't part of the session, so a changed instruction counts from the next
  message.
- **Thinking** streams as each program shows it in a terminal: Claude Code's
  thinking summaries, which headless it sends only with `--thinking-display
summarized` (also missing from its help), and Codex's reasoning summaries.
  It's saved with the reply (`chat_messages.reasoning`). A web search or page
  read shows as the reply's activity.
- **Stop** interrupts the program as Esc does in its terminal, so it records the
  partial reply itself. One that doesn't end in five seconds is killed.
- **Another program** can take a chat over. Each program goes on from its own
  last reply in the chat (`findResumePoint`), branching from it when other
  messages came after, or starts a session when it has never answered there.
  The messages its session doesn't hold, from the other program or from before
  the app kept sessions, go ahead of the new message as text, with their
  transcripts and images (`src/ai/chat/handoff.ts`). Only each reply's text
  goes: the app never saw the other program's tool calls. From then on the
  session holds them like anything else, and the program compacts them as it
  likes. A chat whose session the program has deleted is refused: the app
  doesn't rebuild one.

The app's own small jobs, like titles, run as a plain model with no tools,
settings or saved session, since they read text they shouldn't act on: Claude
Code's Haiku, or Codex's default model when it's the only one.

At startup the API asks both for their models (`src/memory/chatCatalog.ts`).
It needs only one; a missing one is logged with why, and its models stay out
until a restart finds it.

## Transcription

Audio is transcribed on this machine by whisper.cpp, through the
`@fugood/whisper.node` binding, whose prebuilt build for this platform the
install picks (Metal on Apple Silicon, the CPU elsewhere). ffmpeg, from
`ffmpeg-static`, decodes the file to 16kHz PCM (`src/ai/transcription/decodeAudio.ts`);
Silero voice detection finds the speech, and only that is transcribed, with
times mapped back to the original (`src/ai/transcription/speechOnly.ts`). The language is
detected. The transcript is joined into paragraphs, breaking where the
speaker pauses or at a sentence end once a paragraph passes 500 characters,
and `transcribeAI` gives up on a run that finishes no segment for ten
minutes. Models download into `DATA_DIR/models` the first time they're used,
from Hugging Face at a fixed commit, and a download whose sha256 isn't the one
pinned in `ai_transcribe_client.ts` is thrown away (`src/ai/transcription/modelFiles.ts`).

Dictating a message skips all of the above but the model: `POST
/speech/transcribe` takes a short recording as its body and answers with the
text, with no job, no row and no file left behind. Recordings go one at a time
through a Whisper context that stays loaded for five minutes after the last
one, so the next message doesn't wait for it to load. If the request goes away,
a recording not yet being transcribed is skipped, and one that is gets to
finish, because stopping whisper.cpp ties up its context for far longer (see
`runWhisper`). The text is then tidied (`tidyDictation`) on the helper model
that names conversations, with the instructions in server-kit's
`transcription/dictationTidy.ts`; a failure, a 20-second wait, or an answer
that doesn't look like the same words cleaned up leaves the text as Whisper
heard it.

## External dependencies

The programs the API runs: Claude Code or Codex (logged in, either is enough), ffmpeg and yt-dlp, and it loads the whisper.cpp binding. It runs a
**fail-fast preflight** on boot (`startup.ts` → `verifyServices`): if any of
them can't run, it aborts instead of starting half-alive.

## Message queues

Defined in `src/message-queue/queues.ts`:

| Queue                | Producer → Consumer                          | Payload                                          |
| -------------------- | -------------------------------------------- | ------------------------------------------------ |
| `yt_fetch`           | upload route → YouTube fetch                 | `{ audioUploadId, url, useCaptionsIfAvailable }` |
| `yt_fetch_failed`    | YouTube fetch → job update                   | `{ audioUploadId, error? }`                      |
| `caption_transcript` | YouTube fetch → transcription                | `{ audioUploadId, transcript }`                  |
| `transcribe`         | upload route / YouTube fetch → transcription | `{ audioUploadId }`                              |
| `transcribe_done`    | transcription → browser notifier             | `{ audioUploadId }`                              |

The queues are in memory (`src/message-queue/messageQueue.ts`). Each
queue's consumer takes its messages one at a time, in the order they were
published, and publishing never runs a handler inside the publisher.

Each consumer sets how many attempts a message gets:
`mq.consume(queue, handler, { attempts })`. A handler fails an attempt by
throwing, and the next attempt runs 2 seconds later. A message that fails its
last attempt or throws a `DeadLetterError` is given up and logged with its
payload. Transcription and the YouTube fetch record their failures on the job
row first, so the user sees them.

A transcription handler that fails a job it claimed hands the claim back before
its next attempt, so that attempt finds the job queued.

Nothing on the queues outlives the process. The job rows do: at startup, before
the consumers start, `resumeUnfinishedJobs` returns every job left `processing`
to `queued`, then queues every unfinished job again. A YouTube job is fetched
again, with the caption preference stored on its row; any other is transcribed.

## End-to-end flow (audio upload)

```
  browser
    │  upload audio
    ▼
  api: create AudioTranscriptionJobs (queued)
    │
    ├──── transcribe ────▶ api, transcription handler:
    │                        claim job, transcribe the file with Whisper,
    │                        save transcript and complete job in SQLite
    │◀── transcribe_done ────┘
    │
    └── GET /events: jobUpdated to every connected browser
```

A YouTube upload takes the same path one step earlier: the API publishes
`yt_fetch`, and the YouTube fetch (`src/transcription/youtubeFetch.ts`, running the
`yt-dlp` program) takes it. When captions are preferred, it tries them first:
if the video has a caption track, it skips the audio download and publishes
`caption_transcript` with the caption text in the message, which the
transcription handler stores as the transcript. Otherwise it stores audio under
the job's `audioUploadId` and publishes `transcribe`.

Completed transcripts are immutable. The API has no rerun route, and a source
linked to a message or reserved for a response cannot be deleted. Trying another
transcription requires a new upload and job, so old conversation history cannot
change underneath a message. The database holds this for messages too: triggers
(`drizzle/0003_immutable_messages.sql`) refuse any UPDATE to `chat_messages`,
`chat_message_attachments` and `transcript_contents`, so an edit deletes rows
and inserts new ones. A table with a foreign key to `chat_messages`, however
indirect, needs the trigger too; `test/unit/immutableTables.test.ts` fails,
naming the table, until it has one.

**Transcripts are not summarized.** The transcript is stored in SQLite under
the audio job's `audioUploadId`. The user feeds one or more completed jobs to a
model through `chat_message_attachments`, which preserves their link
order. There is no second job pipeline: the prompt contains the linked
transcripts plus whatever the user types, and the reply streams over the same
SSE endpoint every other chat turn uses.

Job state transitions are **claimed atomically**: only a queued job can be
claimed. Every claim gets a new token, which prevents an older attempt from
writing a stale result if it later finishes.

## Running

One process, `api`, on the user's machine, listening on `127.0.0.1:PORT`
only. It serves the built client (`client/dist`, `CLIENT_DIR`) on its own
origin, so the page, the API and its event stream share one origin and one
port. Under `bun run dev` the client isn't built: Vite serves it on its own
port and calls the API on this one. The desktop app (`desktop/`) starts this
same process and shows the page in its own window.

With no sign-in, the browser is the way in, so the API answers only pages it
trusts (`src/allowedHosts.ts`): this machine's.

- a request addressed to anything but `localhost`, `127.0.0.1`, `[::1]` or a
  name in `ALLOWED_HOSTS` is refused, which stops DNS rebinding;
- the desktop app's phone access comes in on a port of its own
  (`127.0.0.1:PHONE_PORT`), which is what `tailscale serve` is pointed at. Every
  request there must be under the phone access name and carry the account that
  turned it on, in the `Tailscale-User-Login` header Tailscale sets, since a
  tailnet can hold other people's devices. The port is what tells a phone from
  this machine, because Tailscale passes on whatever `Host` the caller sent. The
  app sends the name and account over its IPC channel (`process.on("message")`),
  so it can turn this on and off without restarting the server. A name in
  `ALLOWED_HOSTS` has no such check;
- both checks wrap the app (`forThisMachine`, `forPhone`) instead of being
  middleware in it, so no path the router reads oddly gets past them;
- CORS lets only a trusted page read a response; any other site's JSON or
  DELETE is refused at the preflight;
- a form post, which a browser sends cross-site without asking, is refused
  unless it comes from a trusted page.

Transcription runs inside it, one message per queue at a time, so there are no
worker replicas to scale.
