/**
 * How many Postgres connections the API may hold, and how many it opens at
 * startup.
 *
 * Supabase's session pooler admits a fixed number of clients across every
 * process on the project, and refuses the next one outright (`EMAXCONNSESSION
 * max clients reached in session mode`) rather than queueing it. postgres.js
 * defaults to 10 and never closes idle connections, so a process holds every
 * connection it ever opened.
 *
 * What shares the pooler: the deployed API; the migrate one-shot's single
 * connection, which a deploy runs beside the old API (compose stops the old
 * API before starting the new one, so two never overlap); and, while
 * production shares the dev Supabase project, a local API or test run. The
 * instances of the deployed API split their share between them.
 */
export const SESSION_POOLER_CLIENT_LIMIT = 15;

/** The migrate one-shot's client (scripts/migrate.ts). */
export const MIGRATION_CONNECTIONS = 1;

/**
 * What the deployed API holds across all its instances. The rest of the
 * pooler is for the migrate one-shot and, while production shares the dev
 * Supabase project, a local API or test run.
 */
export const DEPLOYED_API_CONNECTIONS = 7;

/**
 * Connections pingDb opens at startup, so early requests skip the ~1.5 s it
 * costs to open one. Enough for a message turn's five.
 */
const CONNECTIONS_TO_WARM = 5;

/**
 * One instance's share of DEPLOYED_API_CONNECTIONS.
 *
 * `size` is postgres.js `max`: queries beyond it wait for a free connection.
 * A message turn can fire five queries at once, beside transcriptions being
 * saved and the storage sweep, which holds one connection for its lock.
 */
export function databasePool(apiInstances: number) {
  const size = Math.floor(DEPLOYED_API_CONNECTIONS / apiInstances);
  if (size < 1) {
    throw new Error(
      `${apiInstances} API instances can't share ${DEPLOYED_API_CONNECTIONS} database connections`,
    );
  }
  return { size, connectionsToWarm: Math.min(CONNECTIONS_TO_WARM, size) };
}
