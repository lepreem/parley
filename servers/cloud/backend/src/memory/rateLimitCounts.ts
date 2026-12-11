/** What rate limits count with. */

import { MemoryStore } from "hono-rate-limiter";

const stores: MemoryStore[] = [];

/**
 * Somewhere for one rate limit to count, in this process's memory, so no
 * request waits on a round trip to a shared store. The counts stay exact with
 * several instances: Caddy sends every request of one user, and every /auth/*
 * or guest request of one address, to the same one (deploy/parley.caddy).
 */
export function createStore() {
  const store = new MemoryStore();
  stores.push(store);
  return store;
}

/** Test-only: clears every count, so cases don't spend each other's budgets. */
export function resetRateLimits() {
  for (const store of stores) store.resetAll();
}
