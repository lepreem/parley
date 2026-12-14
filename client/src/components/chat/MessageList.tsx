import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type TouchEvent,
} from "react";
import type { ChatMessage, TurnStats } from "../../api/messages";
import { Icon } from "../ui/Icon";
import { Meter } from "../ui/Meter";
import { AssistantTurn } from "./AssistantTurn";
import { CanEditContext } from "./canEditContext";
import { ToolApprovals } from "./ToolApprovals";
import { ToolResultTurn, UserTurn } from "./UserTurn";
import type { PendingTurn } from "./types";
import type { PermissionMode } from "../../api/toolApprovals";

/** Further than this from the bottom and the view stops following. */
const DETACH_PX = 80;

/** This close to the bottom counts as at it, after rounding. */
const AT_BOTTOM_PX = 4;

/** Keys that scroll the view back through the history. */
const SCROLL_UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

function EmptyState() {
  return (
    <div className="flex h-full animate-fade-in flex-col items-center justify-center px-6 text-center">
      <Meter state="ready" className="h-5" />
      <h2 className="mt-5 font-mono text-xl tracking-tight">
        Bring a recording.
      </h2>
      <p className="mt-3 max-w-md text-sm leading-relaxed text-muted">
        Drop audio, video, or a YouTube link and it becomes a transcript you can
        question — several at once, in one message.
      </p>
    </div>
  );
}

function LoadingTurns() {
  return (
    <div className="animate-pulse space-y-6 py-8">
      <div className="ml-auto h-16 w-2/3 rounded-2xl bg-sunk" />
      <div className="h-24 w-full rounded-2xl bg-sunk" />
    </div>
  );
}

/** A message already stored. */
const StoredTurn = memo(function StoredTurn({
  message,
  onEdit,
  stats,
  handoffKey,
}: {
  message: ChatMessage;
  onEdit: (message: ChatMessage, content: string) => void;
  stats: TurnStats | undefined;
  handoffKey: string | undefined;
}) {
  if (message.toolResultOf) {
    return (
      <ToolResultTurn
        toolName={message.toolResultOf}
        content={message.content}
        transcripts={message.transcriptAttachments}
      />
    );
  }
  if (message.role === "user") {
    return (
      <UserTurn
        content={message.content}
        images={message.attachments}
        transcripts={message.transcriptAttachments}
        onEdit={(content) => onEdit(message, content)}
      />
    );
  }
  return (
    <AssistantTurn
      content={message.content}
      modelId={message.chosenModelId}
      stopped={message.stopped}
      sources={message.sources}
      reasoning={message.reasoning}
      stats={stats}
      handoffKey={handoffKey}
    />
  );
});

/**
 * The stored history, memoized whole: a streaming reply re-renders only the
 * turn it's writing, not a long history on every update. The last reply
 * takes the reveal over from the turn that streamed it.
 */
const StoredTurns = memo(function StoredTurns({
  messages,
  onEdit,
  turnStats,
  handoffKey,
}: {
  messages: ChatMessage[];
  onEdit: (message: ChatMessage, content: string) => void;
  turnStats: Record<string, TurnStats>;
  handoffKey: string | undefined;
}) {
  const last = messages[messages.length - 1];
  return messages.map((message) => (
    <StoredTurn
      key={message.id}
      message={message}
      onEdit={onEdit}
      stats={turnStats[message.id]}
      handoffKey={
        message === last && message.role === "assistant"
          ? handoffKey
          : undefined
      }
    />
  ));
});

export function MessageList({
  messages,
  pending,
  conversationId,
  onPermissionModeChange,
  loading,
  onEdit,
  canEdit,
  turnStats,
}: {
  messages: ChatMessage[];
  pending: PendingTurn | null;
  conversationId: string | undefined;
  /** For an answer that also changes how later messages are allowed to act. */
  onPermissionModeChange: (mode: PermissionMode) => void;
  loading: boolean;
  /** Replaces a user message, and every turn after it, with a new turn. */
  onEdit: (message: ChatMessage, content: string) => void;
  canEdit: boolean;
  /** Stats for the replies streamed to this page, by message id. */
  turnStats: Record<string, TurnStats>;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  /**
   * Following the reply is the default, but reading back through history
   * wins: scrolling up detaches, and nothing pulls the view down again until
   * you return to the bottom. A ref, since it's read on every resize.
   */
  const stuck = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const touchY = useRef<number | null>(null);

  const stick = useCallback((value: boolean) => {
    stuck.current = value;
    setShowJump(!value);
  }, []);

  const pinToBottom = useCallback(() => {
    const scroller = scrollRef.current;
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, []);

  const handleScroll = () => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const distanceFromBottom =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (distanceFromBottom <= AT_BOTTOM_PX) stick(true);
    else if (distanceFromBottom > DETACH_PX) stick(false);
  };

  // Any gesture back up the history detaches at once, however small, so a
  // growing reply can't tug the view back down mid-scroll.
  const detachUnlessAtTop = () => {
    if (scrollRef.current?.scrollTop) stick(false);
  };
  const handleTouchMove = (event: TouchEvent) => {
    const y = event.touches[0]?.clientY;
    if (y === undefined) return;
    if (touchY.current !== null && y > touchY.current) detachUnlessAtTop();
    touchY.current = y;
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    if (SCROLL_UP_KEYS.has(event.key)) detachUnlessAtTop();
  };

  // Content growing (a reply, an image loading) and the view shrinking (the
  // composer growing) both keep the bottom in view while following. Pinned
  // after layout and before paint, so the text never shows a frame off.
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    const observer = new ResizeObserver(() => {
      if (stuck.current) pinToBottom();
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [pinToBottom]);

  const followToBottom = useCallback(() => {
    if (stuck.current) pinToBottom();
  }, [pinToBottom]);

  // Another chat starts at its bottom, and fades in rather than swapping.
  // A new chat getting its id isn't another chat: its first turn stays put.
  const [shownConversation, setShownConversation] = useState(conversationId);
  const [generation, setGeneration] = useState(0);
  if (conversationId !== shownConversation) {
    setShownConversation(conversationId);
    setShowJump(false);
    if (shownConversation !== undefined) setGeneration((count) => count + 1);
  }
  useLayoutEffect(() => {
    stuck.current = true;
    pinToBottom();
  }, [conversationId, pinToBottom]);

  // Sending follows the reply, wherever you'd scrolled to.
  const hasPending = !!pending;
  useLayoutEffect(() => {
    if (!hasPending) return;
    stuck.current = true;
    pinToBottom();
  }, [hasPending, pinToBottom]);

  // The memoized turns get one handler that never changes; it calls the
  // latest `onEdit`.
  const onEditRef = useRef(onEdit);
  useLayoutEffect(() => {
    onEditRef.current = onEdit;
  });
  const editMessage = useCallback(
    (message: ChatMessage, content: string) =>
      onEditRef.current(message, content),
    [],
  );

  // While an edit is answered, the turns it replaces are already gone on the
  // server; show the conversation as it will read once the edit lands.
  const replacedAt = pending?.replacesMessageId
    ? messages.findIndex((message) => message.id === pending.replacesMessageId)
    : -1;
  const shown = useMemo(
    () => (replacedAt >= 0 ? messages.slice(0, replacedAt) : messages),
    [messages, replacedAt],
  );

  const isEmpty = messages.length === 0 && !pending && !loading;

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={(event) => {
          if (event.deltaY < 0) detachUnlessAtTop();
        }}
        onTouchStart={(event) => {
          touchY.current = event.touches[0]?.clientY ?? null;
        }}
        onTouchMove={handleTouchMove}
        onKeyDown={handleKeyDown}
        className="h-full overflow-y-auto overscroll-contain"
      >
        <div
          ref={contentRef}
          className="mx-auto w-full max-w-[46rem] px-4 pb-6 pt-8"
        >
          {isEmpty ? (
            <div className="h-[60vh]">
              <EmptyState />
            </div>
          ) : loading ? (
            <LoadingTurns />
          ) : (
            <div key={generation} className="animate-fade-in space-y-8">
              <CanEditContext value={canEdit && !pending}>
                <StoredTurns
                  messages={shown}
                  onEdit={editMessage}
                  turnStats={turnStats}
                  handoffKey={conversationId}
                />
              </CanEditContext>

              {pending && !pending.reloading && (
                <>
                  <div className="animate-rise-in">
                    {pending.toolResultOf ? (
                      <ToolResultTurn
                        toolName={pending.toolResultOf}
                        content={pending.content}
                        transcripts={pending.transcripts}
                      />
                    ) : (
                      <UserTurn
                        content={pending.content}
                        images={pending.images}
                        transcripts={pending.transcripts}
                      />
                    )}
                  </div>
                  <div className="animate-fade-in [animation-delay:120ms]">
                    <AssistantTurn
                      content={pending.assistantContent}
                      reasoning={pending.reasoning}
                      streaming
                      activity={pending.activity}
                      elsewhere={pending.elsewhere}
                      handoffKey={conversationId}
                    />
                  </div>
                  {conversationId && (
                    <ToolApprovals
                      conversationId={conversationId}
                      onShown={followToBottom}
                      onPermissionModeChange={onPermissionModeChange}
                    />
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {showJump && (
        <button
          type="button"
          onClick={() => {
            const scroller = scrollRef.current;
            scroller?.scrollTo({
              top: scroller.scrollHeight,
              behavior: "smooth",
            });
          }}
          aria-label="Jump to the latest message"
          className="press absolute bottom-4 left-1/2 -translate-x-1/2 animate-pop-in rounded-full border border-line bg-surface p-2 text-muted shadow-md hover:text-ink"
        >
          <Icon name="arrowDown" className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}
