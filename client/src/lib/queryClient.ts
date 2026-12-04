import { QueryClient, type Query } from "@tanstack/react-query";
import { createSyncStoragePersister } from "@tanstack/query-sync-storage-persister";
import {
  removeOldestQuery,
  type PersistRetryer,
} from "@tanstack/react-query-persist-client";
import type { Server } from "../api/server";
import type { Tier } from "@parley/contract/tiers";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      staleTime: 30_000,
    },
  },
});

type ServerId = Server["id"];

/**
 * Centralized query keys so the job-update bridge and mutations stay in sync. Each
 * starts with the server it was asked of, since the two servers' ids and
 * catalogs are unrelated.
 */
export const queryKeys = {
  /** A guest is offered fewer models, so their catalog is kept apart. */
  chatModels: (server: ServerId, tier: Tier | null) =>
    [server, "models", "chat", tier ?? "local"] as const,
  jobLists: (server: ServerId) => [server, "jobs"] as const,
  everyJob: (server: ServerId) => [server, "job"] as const,
  job: (server: ServerId, audioUploadId: string) =>
    [server, "job", audioUploadId] as const,
  conversations: (server: ServerId) => [server, "conversations"] as const,
  projects: (server: ServerId) => [server, "projects"] as const,
  messages: (server: ServerId, conversationId: string) =>
    [server, "conversations", conversationId, "messages"] as const,
  toolApprovals: (server: ServerId, conversationId: string) =>
    [server, "conversations", conversationId, "toolApprovals"] as const,
  health: (server: ServerId) => [server, "health"] as const,
  guestChat: (server: ServerId) => [server, "guestChat"] as const,
  /** By user too: signing out leaves the cache, and the next person's differs. */
  profile: (server: ServerId, userId: string) =>
    [server, "profile", userId] as const,
};

/**
 * How many chats keep their messages on disk: the ones read most recently,
 * so reopening Parley shows the chat it was left on before the network has
 * answered. The rest are refetched when opened.
 */
const CHATS_KEPT_ON_DISK = 5;

function isMessagesQuery(query: Query): boolean {
  const [, root, , leaf] = query.queryKey as string[];
  return root === "conversations" && leaf === "messages";
}

/**
 * Messages as the server sent them. A chat this client just sent to holds
 * made-up ids and is marked stale until its next fetch, and a reply in
 * progress is over by the time the page is opened again: both are left in
 * memory.
 */
function keepsMessagesOnDisk(query: Query): boolean {
  const data = query.state.data as { replyInProgress?: unknown } | undefined;
  if (query.state.isInvalidated || data?.replyInProgress) return false;
  const newer = queryClient.getQueryCache().findAll({
    predicate: (other) =>
      isMessagesQuery(other) &&
      other.state.dataUpdatedAt > query.state.dataUpdatedAt,
  }).length;
  return newer < CHATS_KEPT_ON_DISK;
}

/**
 * Only what is worth having on disk: the model catalogs, which are large and
 * change about daily, the conversation and project lists and the profile,
 * which paint the sidebar (without the profile, everyone's default picture
 * would flash first), and the messages of the last few chats read.
 *
 * Restored data is stale, so whatever is on screen is fetched again at once;
 * the disk copy only decides what shows while that's on its way.
 */
function shouldPersist(query: Query): boolean {
  if (query.state.status !== "success") return false;
  if (isMessagesQuery(query)) return keepsMessagesOnDisk(query);
  const [, root, second] = query.queryKey as string[];
  if (root === "models" || root === "projects" || root === "profile")
    return true;
  return root === "conversations" && second === undefined;
}

/**
 * When the disk copy is over the storage quota, a chat's messages go first,
 * oldest first, before anything the sidebar or pickers paint from.
 */
const dropOldestChat: PersistRetryer = (props) => {
  const { queries } = props.persistedClient.clientState;
  const chats = queries
    .filter((query) => (query.queryKey as string[])[3] === "messages")
    .sort((a, b) => a.state.dataUpdatedAt - b.state.dataUpdatedAt);
  if (chats.length === 0) return removeOldestQuery(props);
  return {
    ...props.persistedClient,
    clientState: {
      ...props.persistedClient.clientState,
      queries: queries.filter((query) => query !== chats[0]),
    },
  };
};

/**
 * Messages are the one thing on disk that's private to the person, so they
 * go when the session does rather than waiting for the next person to open a
 * chat.
 */
export function forgetMessages(): void {
  queryClient.removeQueries({ predicate: isMessagesQuery });
}

/**
 * Reading localStorage can throw outright when storage is blocked (private
 * browsing, cookies disabled). The persister no-ops on undefined, so failing
 * to cache costs a round trip rather than the whole app.
 */
function availableStorage(): Storage | undefined {
  try {
    const probe = "__parley_probe__";
    window.localStorage.setItem(probe, probe);
    window.localStorage.removeItem(probe);
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export const persistOptions = {
  persister: createSyncStoragePersister({
    storage: availableStorage(),
    key: "parley-query-cache",
    retry: dropOldestChat,
  }),
  maxAge: 24 * 60 * 60 * 1000,
  // Bump when a cached shape changes, or what a catalog lists does, to drop
  // entries written by an older build.
  buster: "v6",
  dehydrateOptions: { shouldDehydrateQuery: shouldPersist },
};
