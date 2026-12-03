import { useContext, useEffect } from "react";
import { useQueryClient, type Query } from "@tanstack/react-query";
import type { MessagesResponse } from "../api/messages";
import { queryKeys } from "../lib/queryClient";
import { useServer } from "../hooks/server/useServer";
import { EventsContext } from "./context";

/** A chat shown with a reply this page isn't streaming, so it can't see it end. */
function showsReplyElsewhere(query: Query) {
  return !!(query.state.data as MessagesResponse | undefined)?.replyInProgress;
}

/**
 * Reads a chat again once the server says its reply finished, for a page
 * that's only showing how far that reply had got: one reloaded mid-reply,
 * another tab, or a reply the server started itself (replyStarted). A page
 * streaming the reply itself writes the turn into the cache as it ends, so
 * it's left alone.
 */
export function useReplyUpdatesBridge(enabled: boolean) {
  const server = useServer();
  const events = useContext(EventsContext);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!enabled || !events) return;
    // Chats with a reply the server started itself, whose finish is read
    // again even if a refetch meanwhile lost the placeholder below: the
    // instance writing it may not be the one this page reads from.
    const startedByServer = new Set<string>();

    const stopApprovals = events.subscribe(
      "toolApprovalsChanged",
      ({ conversationId, approvals }) => {
        queryClient.setQueryData(
          queryKeys.toolApprovals(server.id, conversationId),
          approvals,
        );
      },
    );
    // The model answering a background tool's result: shown as coming, the
    // way a reply from another tab is, until replyFinished.
    const stopStarted = events.subscribe(
      "replyStarted",
      ({ conversationId, toolResultOf }) => {
        startedByServer.add(conversationId);
        queryClient.setQueryData<MessagesResponse>(
          queryKeys.messages(server.id, conversationId),
          (data) =>
            data && !data.replyInProgress
              ? {
                  ...data,
                  replyInProgress: {
                    content: "",
                    assistantContent: "",
                    toolResultOf,
                  },
                }
              : data,
        );
      },
    );
    const stopFinished = events.subscribe(
      "replyFinished",
      ({ conversationId }) => {
        if (!conversationId) return;
        queryClient.setQueryData(
          queryKeys.toolApprovals(server.id, conversationId),
          [],
        );
        const started = startedByServer.delete(conversationId);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.messages(server.id, conversationId),
          predicate: (query) => started || showsReplyElsewhere(query),
        });
        // A first turn names the chat.
        void queryClient.invalidateQueries({
          queryKey: queryKeys.conversations(server.id),
          exact: true,
        });
      },
    );
    // Both catalogs, a guest's and a member's.
    const stopModels = events.subscribe("chatModelsChanged", () => {
      void queryClient.invalidateQueries({
        queryKey: [server.id, "models", "chat"],
      });
    });
    return () => {
      stopApprovals();
      stopStarted();
      stopFinished();
      stopModels();
    };
  }, [enabled, server, events, queryClient]);

  // A reply that finished while the stream was down reached nobody, so each
  // time it opens, any chat still showing one is read again.
  const connected = events?.connected ?? false;
  useEffect(() => {
    if (!enabled || !connected) return;
    void queryClient.invalidateQueries({
      queryKey: queryKeys.conversations(server.id),
      predicate: showsReplyElsewhere,
    });
  }, [enabled, connected, server, queryClient]);
}
