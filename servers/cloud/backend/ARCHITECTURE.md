# Backend architecture

A monolith. Everything under `backend/` is a single package
(`@parley/cloud`) that runs as one process, `api`:

- the HTTP service clients talk to, with job updates pushed over server-sent
  events (`GET /events`). In production it also serves the built client
  (`CLIENT_DIR`) on `/`, `/chat` and `/chat/*`, so the page and the API share
  one origin and the session cookie is first-party.
- transcription, which it takes from a RabbitMQ queue. See
  [Why transcription runs in the API](#why-transcription-runs-in-the-api).
- YouTube captions, which it fetches from Supadata (`src/youtubeCaptions/`), taking
  each video from a RabbitMQ queue too.

The source is all in `src/`, entry point `src/index.ts`. `scripts/` holds the
one-shots (migrate, baseline, push-storage) and `test/` the tests.

## Folder layout

A folder under `src/` is named for one of two things:

- **A kind of service**, which it keeps behind one interface: `db/` and
  `data/` (Postgres through Drizzle), `storage/` (the Supabase bucket),
  `message-queue/` (RabbitMQ), `ai/` (OpenRouter and Deepgram), `auth/`
  (WorkOS), `youtubeCaptions/` (Supadata), `sse/`, `memory/` (state held in
  this process) and `recurring/` (work on a timer). The folder is named for
  what the service does, never for the company: the company is one file
  inside (`auth/workos.ts`, `message-queue/rabbitmq.ts`,
  `ai/chat/openRouter.ts`), and the folder's `index.ts` is the interface the
  rest of the app uses. Switching companies changes that folder, and the
  interface as little as it can. The file names inside say what the app uses
  it for: `memory/historyText.ts`, `recurring/guestSweep.ts`.
- **What the app does**, combining those: `chat/`, `transcription/`,
  `uploads/`, plus `controllers/`, `routes/`, `middleware/` and `schema/` for
  HTTP.

Lint (`eslint.config.js`) holds the technology folders to this:

- Only the folder that owns a library imports it (`local/library-owner`):
  Drizzle and Postgres in `db/` and `data/`, Supabase in `storage/`, and so on.
  `hono/streaming` stays in `@parley/server-kit/sse`.
- A module-level container that starts empty, or a `MemoryStore`, goes in
  `memory/`, so that folder lists everything a second instance wouldn't share.
- `setInterval` goes in `recurring/`, so that folder lists everything that runs
  over and over.
- The service folders are imported through their entry file only
  (`local/public-module-entry`), and a folder that owns a library must have
  one: lint refuses to start otherwise.

## Attachment vocabulary

- **Attachment** is the stored database object. Use **upload** for uploading operations.
- **Linked / unlinked** describes whether a saved message references an attachment. Use **link / unlink** for changing that relationship.
- **Reserved / unreserved** describes whether an active turn reservation protects an attachment. Use **reserve / release** for changing that protection.
- Linking and reservation are independent. Deletion requires ownership and an attachment that is both **unlinked and unreserved**. Spell out both states in deletion helpers.

Backend TypeScript uses `Attachments`, `attachmentId`, and `ChatMessageAttachmentLinks`.
Physical SQL names and API fields such as `imageUploadId` and `audioUploadId` retain their existing names.

## External dependencies

The API runs a **fail-fast preflight** on boot (`startup.ts` →
`verifyServices`): if any dependency it needs is down, it aborts instead of
starting half-alive.

## Message queues

Defined in `src/message-queue/queues.ts`, each named for what its consumer
does with a message, with `yt_` on the ones only YouTube uploads go through:

| Queue                               | Producer → Consumer | Payload                          |
| ----------------------------------- | ------------------- | -------------------------------- |
| `yt_fetch_captions_single_consumer` | api → api           | `{ audioUploadId, url, userId }` |
| `transcribe_audio`                  | api → api           | `{ audioUploadId }`              |
| `resume_agent_tool_calls`           | api → api           | `{ kind, resourceId, userId }`   |

The API publishes to all three and consumes them too.

`resume_agent_tool_calls` says background work an agent tool started may be
done, like a video's captions after `add_youtube_transcript`. Its consumer
marks the calls waiting on it ready and asks the model again with the result,
as a new message in the chat (`src/agentTools/asyncWork.ts`). The calls'
rows in `async_tool_calls` carry them from there, not the message: a sweep
every 30 seconds (`src/recurring/asyncToolCallSweep.ts`) picks up any whose
message was lost or whose chat was busy. A queue is what keeps an
upload's job across a restart or deploy, and what holds back the ones over
the concurrency limit until there's room.

Each consumer sets how many messages it works on at once,
`mq.consume(queue, handler, { attempts, prefetch })`, 1 unless it says
otherwise. `transcribe_audio` takes `getTranscriptionConcurrency()`
(`src/transcription/transcribeJob.ts`): 40, under the 50 transcriptions Deepgram runs at
once for a project, divided by `API_INSTANCES` so every instance together
stays under it. Captions go one at a time across every instance: their queue
has RabbitMQ's single active consumer (`SINGLE_ACTIVE_CONSUMER_QUEUES`), so
only one instance's consumer gets messages and another takes over if it
goes. Supadata's free plan answers one request a second, and each takes a
couple of seconds.

Events for the GET /events streams don't go through a queue: `eventHub.send`
broadcasts on the `server_events` fanout exchange, every instance listens on
a queue of its own, and the one holding the user's streams writes the event.
A job finishes on whichever instance took it, which needn't be the user's.

Each consumer also sets how many attempts a message gets. A handler fails an attempt by
throwing, and the next attempt runs 2 seconds later in the same process.
A message that fails its last attempt, throws a `DeadLetterError`, or isn't
valid JSON of its queue's shape (the schemas in `queues.ts`) is published to the `dead_letter` queue under its original queue's
name, with the reason in an `x-failure-reason` header, and then acked.
Nothing is requeued, and nothing consumes `dead_letter`: replay by hand once
the cause is fixed.

A transcription that fails a job it claimed hands the claim back before its next
attempt, so that attempt finds the job queued. If it can't hand the claim
back, the job stays `processing` and the message is dead-lettered; set the
job back to `queued` with no claim token before replaying it.

A lost RabbitMQ connection or channel exits the process with code 1. Nothing
reconnects in-process; the platform's restart policy brings it back.

## End-to-end flow (audio upload)

```
  browser
    │  upload audio
    ▼
  ┌──────┐  create AudioTranscriptionJobs (queued)   ┌──────────┐
  │ api  │ ───────── publish transcribe_audio ──────▶│ RabbitMQ │
  │      │ ◀──────── consume transcribe_audio ───────┤          │
  └──────┘                                           └──────────┘
    │  claim job, sign audio URL, call Deepgram,
    │  save transcript and complete job in Postgres
    └── GET /events: jobUpdated to the user's streams ──▶ browser
```

A YouTube upload publishes `yt_fetch_captions_single_consumer` instead
(`src/transcription/youtubeCaptionsJob.ts`): the API fetches the video's
captions from Supadata, which fetches them from its own IPs because YouTube
blocks this server's, and saves them as the transcript. A video without
captions fails, telling the person to upload the file. For now the cloud only
takes captions: `POST /upload/youtube` refuses a video with captions turned
off, and the client keeps the option on. A video someone already has a
transcript for is copied without a fetch.

Deleting an unfinished job cancels it. The transcribing worker checks an abort
signal before each step and passes it to Deepgram. A captions fetch already
under way runs to its end, and saving finds no job.

Completed transcripts are immutable. The API has no rerun route, and a source
linked to a message or reserved for a response cannot be deleted. Trying another
transcription requires a new upload and job, so old conversation history cannot
change underneath a message.

**Transcripts are not summarized.** The transcript is stored in Postgres under
the audio job's `audioUploadId`. The user feeds one or more completed jobs to a
model through `chat_message_attachments`, which preserves their link
order. There is no second job pipeline: the prompt contains the linked
transcripts plus whatever the user types, and the reply streams over the same
SSE endpoint every other chat turn uses.

**Audio is kept for a week, a YouTube job's not at all.** Once a job has
its transcript nothing on the server reads its audio, so the hourly storage
sweep (`src/recurring/storageSweep.ts`) marks it deleted in the ledger
(`markFinishedAudioDeleted`) and then removes it like any other unused object:
a YouTube job's as soon as it's transcribed, since the video plays from
YouTube; any other finished job's, failed ones included, a week after its
upload, which is also how long a dead-lettered job's audio stays to replay.
The job and its transcript stay. Until then the client plays the audio from
`GET /jobs/transcribe/:audioUploadId/audio`, a signed link, or null once the
ledger no longer has it confirmed. After that it plays the copy it keeps in
the browser, or the original file the user picks again.

Job state transitions are **claimed atomically**. A fresh delivery can claim
only a queued job; a broker redelivery can reclaim a processing job. Every claim
gets a new token, which prevents an older delivery from writing a stale result if
it later finishes.

## Server-sent events

There are two kinds of stream, and both are read with fetch, not EventSource
(EventSource can't POST):

- **A chat reply** is the response to the POST or PATCH that asks for it:
  `delta` per model chunk (with `activity` and `toolCall` as the model works),
  then `done`, `cancelled` or `error`, and then it
  closes. The turn runs apart from the connection, so a client that leaves
  mid-reply still gets the turn saved.
- **`GET /events`** stays open for as long as the page does. It carries
  `jobUpdated` and `replyFinished`, so a page hears about work it didn't start,
  or a reply it stopped streaming when it reloaded.

| What                                       | Where                                                     |
| ------------------------------------------ | --------------------------------------------------------- |
| A chat reply's stream                      | `src/chat/reply.ts`, started by `src/chat/turn.ts`        |
| Replies being written, for stop and reload | `src/memory/repliesInProgress.ts`                         |
| The queue between a reply and its stream   | `@parley/server-kit/sse/eventQueue`                       |
| `GET /events`, one stream per user         | `src/sse/hub.ts`, `src/controllers/events.controller.ts`  |
| The hub behind it                          | `@parley/server-kit/sse/hub`                              |
| Event names and payloads                   | `ReplyStreamEvents`, `ServerEvents` in `@parley/contract` |
| The client side                            | `client/src/sse/`                                         |

## Signing in

`/auth/login` sends the browser to WorkOS and leaves it a ten-minute
`sign_in` cookie holding two secrets WorkOS made for this sign-in: a `state`
and a PKCE verifier (`auth.startSignIn`). `/auth/callback` signs someone in
only when the `state` WorkOS hands back matches the cookie, and WorkOS trades
the code for a session only when given the verifier. So a callback link works
in the browser that started the sign-in and nowhere else: sent to another
person, it can't sign them in to the sender's account. A callback that is
refused goes back to the client with `?sign_in=failed`, which says so.

One cost: a sign-in that doesn't start at `/auth/login` arrives with no
cookie and is refused. That would include one WorkOS starts itself, such as
its dashboard's "impersonate user".

## Guests

Someone can chat without an account. A guest is a user like any other, on the
`guest` tier (`@parley/contract/tiers`), under an id the API makes
(`guest_<uuid>`), and its session cookie holds a token the API signs itself
rather than one from WorkOS. Everything only guests have is in `src/guest/`
(`guest.<what>`): the token, starting a session, moving to an account, and
deleting expired guests. `requireAuth` accepts either token and sets the
tier; everything behind it works by `userId` and tier, and never asks whether
someone is a guest.

Signing in keeps what a guest made. The guest's cookie is still there when
WorkOS sends them back to `/auth/callback`, which moves the guest's
conversations and messages to their account and deletes the guest, in one
transaction (`guest.moveToAccount`, then `users.adoptGuest`). The account can be new or years old.

What a guest can't do, because it costs money nobody is accountable for:

- **Upload.** Guests chat in text only (`requireFeature("attachments")` on `/upload`). Each
  stored object's key starts with its owner's id, so letting guests upload
  means moving their objects in storage when they sign in; see
  `users.adoptGuest`.
- **Use a model that costs more than $0.10 in / $0.50 out** per million
  tokens, GPT-6 Luna's price (the guest tier's `modelPriceCeiling`).
- **Spend from the main OpenRouter key.** Guest turns, titles included, go
  through `OPENROUTER_GUEST_API_KEY`, whose credit limit in OpenRouter is the
  hard cap on guest spending. Without it, and `GUEST_SESSION_SECRET`, there is
  no guest chat.
- **Send more than ten turns a day from one address** (`guestChatTurn` in
  `src/rateLimit/policies.ts`), counted across guests, since a new guest is
  one click away.

A guest session lasts thirty days from when it starts, and nothing extends it.
The hourly guest sweep (`src/recurring/guestSweep.ts`, calling
`guest.deleteExpired`) deletes guests a day past that, with what they made.

## Deployment & scaling

Production is one VPS running `servers/cloud/compose.yaml` with
`compose.prod.yaml` on top, behind a shared Caddy proxy, deployed by
`.github/workflows/deploy.yml` on every push to `main`. See
[`servers/cloud/deploy/README.md`](../deploy/README.md).

`api` runs as a single instance behind Caddy. Its port is fixed and known
(`PORT`, which also carries its event stream) because Caddy dials it. Do not
randomize it.

A deploy stops the old container before starting the new one. On SIGTERM
the API stops listening, then gives replies being written 20 seconds to
finish and stops the rest as the stop button would, so each is saved with
what it has and its conversation is free (`onShutdown` in `src/index.ts`).
The whole shutdown has 30 seconds, and `stop_grace_period` in `compose.yaml`
has to stay above that or Docker kills the container mid-reply. A reply cut
off by a real crash is still lost, and its conversation refuses messages
until the claim's ten-minute lease runs out. A background tool's result being
answered is waited for the same way (`memory.resumedCalls`); one not started
is left for the next sweep.

Stopping a reply, by the stop button, a time limit or shutdown, doesn't rely
on `fetch` honouring its abort signal: Node's stops following it once the
request has been garbage collected, seconds into a stream
(`untilAborted` in `@parley/server-kit`).

Everything in `src/memory/` (`memory.<what>` in the code) lives in the
process that wrote it: the model lists, the history text below, the rate
limit counts, the session refreshes, and the replies being written. Lint
keeps new state in that folder. So with several instances, every request of
one user has to reach the same one: a stop request or a reloaded page has to
find the instance writing the reply. Caddy hashes the `caddy_route` cookie,
which the API sets to the session's user beside the session cookie
(`src/cookies/session.ts`), and sends `/auth/*` and guests by the client's
address, since those limits count per address (`deploy/parley.caddy`). A
guest gets no `caddy_route`: a new guest is one click away, so routed by
user, one address's guests would be counted on several instances.
`requireAuth` answers a request whose `caddy_route` isn't the account's
user, or is there at all for a guest, with a 421 and the cookie put right,
and the client sends it again.

`API_INSTANCES` (`compose.prod.yaml`) is how many instances there are. It
divides what they share: Deepgram's concurrency (see
[Message queues](#message-queues)) and the deployed API's share of the
session pooler (`databasePool` in `src/db/pool.ts`). What's left before
adding one is in the root TODO.md.

### History text cache

Each `api` process keeps the text of the messages and transcripts it has read
or saved, per conversation (`src/memory/historyText.ts`), and the next
turn's history read leaves that text out. Sending it is most of what the read
costs. The cache needs no shared store, routing or invalidation, because the
text is written once: nothing updates a message's `content` or a transcript in
place, and an edit deletes messages and saves new ones under new ids. The query
still decides which messages, attachments and images a turn gets; the cache
only fills in text for ids it returned. A process that has never seen a
conversation reads it in full once.

The database holds this: triggers (`drizzle/0004_immutable_messages.sql`)
refuse any UPDATE to `chat_messages`, `chat_message_attachments` and
`transcript_contents`, so a feature that tried to rewrite either in place, and
would have let this cache serve the old text, fails instead. Deletes, cascades
included, are unaffected. A table with a foreign key to `chat_messages`, however
indirect, is part of a message and needs the trigger too;
`test/unit/immutableTables.test.ts` fails, naming the table, until it has one.

A trigger can name columns it tolerates changes to
(`refuse_update('some_column')`, `drizzle/0005_tolerate_owner_change.sql`): an
UPDATE that changes only those goes through, and any other column is still
refused. The list says what may change, never what may not, so a new column is
guarded without anyone remembering to. A column belongs on a list only if
changing it leaves the text as it was. Today only `async_tool_calls` has one:
its status, attempts and claim time track the call, and what the call is
stays as written (`drizzle/0016_async_tool_calls_immutable.sql`). The same
test holds each trigger to the list it keeps (`TOLERATED_UPDATES`).

### Schema changes

Deploys build the database from the migrations in `drizzle/`, through the
`migrate` one-shot (`dist/migrate.js`), never from `schema.ts` directly. So
a change to `schema.ts` comes with its migration:

1. Edit `src/db/schema.ts`. `bun run db` (push) is fine for trying it on
   your own database.
2. `bun run db:generate`, and commit the new file in `drizzle/` with the
   change. `test/unit/migrations.test.ts` fails until you do.

What `schema.ts` can't express, such as the triggers above, goes in a
migration written by hand: `bun run db:generate -- --custom --name <name>`
makes the empty file. Push doesn't apply those, so run `bun run db:migrate`
for them; add the file to `HANDWRITTEN_MIGRATIONS` in
`test/helpers/schemaSql.ts` so the integration suites get it too.

A database made with push rather than migrations (the existing ones were)
needs `bun run db:baseline` once before its first `migrate`: it checks the
schema is all there and records the migrations as applied.

## Why transcription runs in the API

It used to be a separate `transcribe-worker` process, from when that process
also wrote summaries; summaries became chat replies, which the API runs. What
was left only waits: it signs a URL to the audio, Deepgram downloads and
transcribes it, and the transcript is saved. Waiting costs a Node process
almost nothing, and the API already waits on longer calls than this for every
chat reply.

A separate process would buy independent scaling, and there is nothing to
scale: one process can wait on more transcriptions than the 50 Deepgram runs
at once. In the API, the user's screen is updated directly when a transcript
is saved, rather than through a message back to the API that could be lost.
