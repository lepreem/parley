# To do

Open work on the cloud server. Paths are under `servers/cloud/backend/`.

## Projects: next steps

The skeleton is in: a project groups chats and gives them instructions
(`src/data/projects.data.ts`, `src/chat/turn.ts`). Agreed, not built:

1. **A library of sources per project.** Opt-in only: a file transcribed in a
   project's chat stays that chat's attachment until the person adds it from
   the project page. Kept in a `project_attachments` table (project,
   attachment, added at), not an array column, so links can't outlive their
   file. The storage sweep has to count these links before deleting a file.
   Nothing is put into the prompt up front: the model gets the titles and a
   tool to read or search one source, and decides whether to fetch at all
   (MCP or a tool of our own, still open).
2. **Default model, effort and web search per project**, for new chats in it.
3. **Deleting a project's chats with it, and undoing deletes.** Deleting a
   project now keeps its chats, in no project. Waits on the "sweeper"
   discussion.
4. **Projects on the local server.** Cloud only for now
   (`Server.projects` in the client).

## Limits

Agent tool calls have no cap since 2026-11-30: a reply goes back to the model
as many times as its tools ask (`src/ai/chat/completion.ts`), and a reply to
a background tool's result can start more. Stop ends a reply as usual. To
discuss: limits in general, which to loosen, and usage buckets the person
manages instead, then the context and
attachment caps in `src/chat/plan.ts`.

## Message latency

Every turn logs its timings ("Message preparation operation completed",
`src/metrics/turnMetrics.ts`). The last measurement put the model's own time
to first token (median 1.76 s) far ahead of everything the server does.

1. **The model.** A faster default, or telling OpenRouter to prefer faster
   providers. A product call; measure first.
2. **`persistAndUnclaimChatTurn` takes ~6 round trips** before `done`
   (`src/data/messages.data.ts`). The user message is inserted first only
   because the database makes its id; with ids made in the app the rest can
   go at once, or in one statement with CTEs.
3. **`done` waits for the title** on a conversation's first turn
   (`writeReply`, `src/chat/reply.ts`). Save the turn without it, write the
   title when it arrives, and push it to the client.
4. **An edit deletes dropped images from storage before it streams**
   (`rewind`, `src/chat/turn.ts`). The ledger already marks them deleted and the sweep removes
   leftovers, so the storage call can run after the stream starts.
5. **Re-signed image URLs are saved before the model call starts**
   (`resolveImageAttachmentUrls`). Only conversations reopened after ~7 days;
   ~300 ms. Return the URLs and save them without waiting.

## Robustness

- **Queue publish gap.** A process that dies between committing a job and
  publishing its work leaves it `queued` forever (`publishOrFail` covers a
  refused publish, not a crash). Fix only if stuck jobs show up: a periodic
  pass that republishes jobs `queued` past a threshold per source (YouTube
  jobs stay `queued` for the whole fetch).
- **Unconfirmed uploads hold storage for hours.** Each upload URL accepts one
  file (50 MB audio, 10 MB image) and an unconfirmed one lives until the
  sweep, 3 to 4 hours. At 30 mints per 15 minutes, one user can park ~18 GB.
  Cap a user's pending uploads.
- History images are signed before the model's image support is checked
  (`read` in `src/chat/turn.ts`, ahead of `planTurn`), so a text-only model
  with stale images costs a storage call, and a storage failure there is a 500
  instead of the 400.

## Say whether a YouTube video is free before it's added

When someone pastes a link, check whether Parley already has that video's
transcript (`findYoutubeTranscript`, reused across users) and say so before
they add it: "Already in Parley, free" or "Uses one of today's 10 videos".
Nothing goes to YouTube, and nobody can browse what others have watched,
since only a link they already have is checked.

- **The daily limit** (`youtubeDaily`) counts every video added, cached or
  not. Stop counting the cached ones once they're shown as free.
- **Later, maybe: search by title.** The cloud names a video's source from
  its transcript, not its real title (the local server has the real one,
  from yt-dlp); real titles mean asking YouTube or a service that does, like
  Supadata's video metadata. A browsable list would also show unlisted videos
  someone added, so it should only show public ones.
- **The paste banner** names a video by its id (`youtube/<id>`). The same
  check could give the name of one Parley already has.

## YouTube audio in the cloud

The cloud only takes a video's captions: YouTube blocks the VPS's downloads.
A video without captions fails, telling the person to upload the file. To
allow audio again, turn on `youtubeAudio` for the cloud in
`client/src/config.ts` and drop the `CAPTIONS_ONLY` check in
`servers/cloud/backend/src/controllers/upload.controller.ts`, once there's a
way to get the audio: Supadata's `generate` mode (a credit per half minute
of video, untested), or a residential proxy. The local server downloads
audio itself, from the person's own connection.

## Move transcription to OpenRouter Whisper

Uploaded files and YouTube videos without captions run on Deepgram
(`src/ai/transcription/deepgram.ts`). When the prepaid
credit gets low ($190.07 on 2026-11-03, about 737 hours), move them to
`openai/whisper-large-v3-turbo` through OpenRouter: $0.0002 to $0.00067 a
minute against Deepgram's $0.0043. Don't run Whisper on the VPS, as the local
server does: on its 2 vCores, a long file would slow the whole site.

- **Split long audio.** OpenRouter caps an upload at 25 MB and its providers
  time out at about 60 seconds, where Deepgram takes one job of any length.
- **Send the audio, not a URL.** Deepgram fetches a signed bucket URL;
  OpenRouter wants the bytes.
- **Keep the timestamps and language.** Ask for `verbose_json` with segment
  timestamps, and check what it reports against `Transcription`.
- **Speakers would be lost.** Deepgram labels who speaks (`speaker` on each
  segment, "Speaker 2:" in the text); Whisper doesn't. Decide whether that's
  acceptable or needs a separate diarization step before moving.
- **Share the call with dictation** (`transcribeDictation` in `dictation.ts`):
  until now the two have had little in common. Decide whether files spend
  from `OPENROUTER_DICTATION_API_KEY`, the main key or one of their own.
- **Remove what only Deepgram needs:** its client, startup ping, model catalog
  and `DEEPGRAM_CONCURRENCY`.

## Scaling past one API instance

Nothing needs this yet, and most of it is done: Caddy sends every request of
one user to the same instance (`caddy_route`, `deploy/parley.caddy`), events
reach every instance through RabbitMQ's `server_events` fanout, captions have
a single active consumer, and `API_INSTANCES` divides Deepgram's concurrency
and the database pool. What's left:

- **Adding the instance.** A second named service in `compose.prod.yaml`
  (`api-2`, with its own alias), both listed as upstreams in
  `deploy/parley.caddy`, and `API_INSTANCES=2`. Check the VPS has the memory
  for another 768 MB.
- **Cancelling a job on another instance.** Deleting an unfinished job
  aborts its transcription only in the process that took it
  (`@parley/server-kit/transcription/jobCancellation`). Caddy sends the delete
  to the user's instance, but the queue may have handed the job to another,
  which then transcribes to the end and finds the job gone when it saves.
  Broadcast the cancel to every instance, as events already are.

## Naming

- The contract's `ChatMessage.attachments` holds only images; rename it
  `imageAttachments`.

## Desktop: no Intel Mac build

Left out on 2026-12-03. The Intel Mac smoke test (`macos-15-intel` in
`.github/workflows/desktop.yml`, `desktop/scripts/smoke.mts`) opens the app,
then transcribing its test clip never finishes and it hits the 30-minute limit.
That happened on 2026-11-04, 11-19 and 11-29, and twice in a row on 12-03
(run 47110343347, commit c5b0f1c4), while other runs pass in one to four
minutes. Nobody has found why: it could be GitHub's Intel machines or a real
hang in Whisper on Intel. To bring it back:

1. Find the cause. A start: the job's server log, which the smoke test prints
   when it fails, and whether Whisper loads its CPU build on that machine.
2. Put `macos-15-intel` back in the workflow, `"x64"` back in `assetFor`
   (`desktop/src/updates.ts`), the Intel link on the download page
   (`client/src/components/auth/DownloadPage.tsx`, and its "no Intel" step), and
   the `x86_64` case in `client/public/install.sh`.
