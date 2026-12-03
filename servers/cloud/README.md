# Cloud server

The hosted Parley: a Hono API in `backend/`, which also transcribes and
fetches YouTube captions through RabbitMQ queues, with Postgres and storage on
Supabase in production. `backend/ARCHITECTURE.md` explains how it
fits together; `deploy/README.md` covers the VPS.

## Develop

Secrets come from Doppler. Put a read-only service token for the `parley` dev
config in `servers/cloud/.env` as `DOPPLER_TOKEN=…` (see `.env.example`).
Then, from the repo root:

```sh
bun run db:start                                 # Postgres on :5432, in Docker
bun run --cwd servers/cloud/backend db:migrate   # its tables
bun run dev     # the API on :3001, the client on :5173
bun run stack   # or: the production topology in Docker (compose.yaml)
```

Development has its own database (`compose.dev.yaml`), so nothing it does
reaches production's. Files are in the same Supabase project as production's,
in buckets of their own: `STORAGE_BUCKET_SUFFIX` (`-dev`) ends their names, and
`bun run storage:push` in `backend/` makes them.

Open <http://localhost:5173>. The API's debugger listens on 9229: add
`127.0.0.1:9229` in `chrome://inspect` and use `debugger;` statements.

In `backend/`: `bun run test`, `bun run typecheck`, `bun run lint`. A schema
change needs `bun run db:generate` too (see ARCHITECTURE.md).
