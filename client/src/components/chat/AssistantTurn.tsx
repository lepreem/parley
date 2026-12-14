import { memo, useState } from "react";
import { useChatModelsQuery } from "../../hooks/queries/useModelsQuery";
import { useServerReady } from "../../hooks/server/useServerReady";
import { Icon } from "../ui/Icon";
import type {
  MessageSource,
  ReplyActivity,
  TurnStats,
} from "../../api/messages";
import { Markdown } from "./Markdown";
import { separateSections } from "./reasoningText";
import { ReplySources } from "./ReplySources";
import { TurnStatsPanel } from "./TurnStatsPanel";
import { useSmoothText } from "./useSmoothText";

const ACTIVITY_LABEL: Record<ReplyActivity, string> = {
  searching: "Searching the web",
  reading: "Reading a page",
};

/** What the reply is doing on the web, until its next words come. */
function ActivityStatus({ activity }: { activity: ReplyActivity }) {
  return (
    <p
      role="status"
      className="flex animate-fade-in items-center gap-1.5 text-sm text-faint"
    >
      <Icon
        name={activity === "searching" ? "search" : "globe"}
        className="h-3.5 w-3.5 shrink-0 animate-pulse"
      />
      {ACTIVITY_LABEL[activity]}…
    </p>
  );
}

/**
 * Past this much thinking the oldest of it is out of view, and the top edge
 * fades rather than cutting a line in half.
 */
const THINKING_FADES_AFTER_CHARS = 280;

/**
 * What the model is thinking while its answer hasn't started, newest at the
 * bottom. The words aren't announced as they stream; "Thinking" is.
 */
function Thinking({ reasoning }: { reasoning: string }) {
  const shown = useSmoothText(reasoning, { live: true });
  return (
    <div className="animate-fade-in">
      <p role="status" className="flex items-center gap-2 text-sm text-muted">
        <span className="typing typing-small" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        Thinking
      </p>
      <div
        className={`thinking ${shown.length > THINKING_FADES_AFTER_CHARS ? "thinking-faded" : ""}`}
      >
        <div className="md md-revealing">
          <Markdown content={separateSections(shown)} />
        </div>
      </div>
    </div>
  );
}

/**
 * The thinking behind an answer once the answer has started: folded away
 * under a "Thinking" toggle above it, and opened in full.
 */
function Thought({ reasoning }: { reasoning: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-3">
      <button
        type="button"
        onClick={() => setOpen((isOpen) => !isOpen)}
        aria-expanded={open}
        className="press -ml-1.5 flex items-center gap-1 rounded-md px-1.5 py-1 text-sm text-muted hover:bg-hover hover:text-ink"
      >
        Thinking
        <Icon
          name="chevronDown"
          className={`h-3 w-3 transition-transform duration-200 ease-soft ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <div className="thought animate-rise-in">
          <div className="md">
            <Markdown content={separateSections(reasoning)} />
          </div>
        </div>
      )}
    </div>
  );
}

export const AssistantTurn = memo(function AssistantTurn({
  content,
  reasoning,
  modelId,
  streaming = false,
  activity,
  elsewhere,
  stopped,
  sources,
  stats,
  handoffKey,
}: {
  content: string;
  /**
   * What the model thought before answering: shown as it streams until the
   * answer starts, then folded away above the answer.
   */
  reasoning?: string | undefined;
  modelId?: string | null;
  streaming?: boolean;
  /** What a streaming reply is doing on the web right now. */
  activity?: ReplyActivity | undefined;
  /** Streaming, but not to this page: `content` is how far it had got. */
  elsewhere?: boolean;
  /** Someone stopped it before it finished. */
  stopped?: boolean;
  /** The web pages the model found or read for it. */
  sources?: MessageSource[];
  /** How the turn went, when it was streamed to this page. */
  stats?: TurnStats | undefined;
  /**
   * Names the reply across the swap from its streaming turn to its stored
   * one, so the text still to reveal carries on rather than appearing at once.
   */
  handoffKey?: string | undefined;
}) {
  const [copied, setCopied] = useState(false);
  const [statsOpen, setStatsOpen] = useState(false);
  const { models } = useChatModelsQuery(useServerReady());
  const model = models.find((entry) => entry.id === modelId);
  const modelName = model?.name ?? modelId;
  const text = useSmoothText(content, { live: streaming, handoffKey });

  const copy = async () => {
    await navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="group/turn">
      {streaming && text.length === 0 && activity ? (
        <ActivityStatus activity={activity} />
      ) : streaming && text.length === 0 && reasoning ? (
        <Thinking reasoning={reasoning} />
      ) : streaming && text.length === 0 ? (
        // Not "Thinking" until it says so: most models don't, they're just
        // slow to start.
        <span
          className="typing animate-fade-in"
          role="status"
          aria-label="Waiting for the reply"
        >
          <span />
          <span />
          <span />
        </span>
      ) : (
        <>
          {reasoning && <Thought reasoning={reasoning} />}
          <div className={streaming ? "md md-revealing" : "md"}>
            <Markdown content={text} />
          </div>
        </>
      )}

      {streaming && text.length > 0 && activity && (
        <div className="mt-2">
          <ActivityStatus activity={activity} />
        </div>
      )}

      {elsewhere && content.length > 0 && (
        <p className="mt-2 text-sm text-faint">
          Still writing
          <span className="caret" />
        </p>
      )}

      {sources && sources.length > 0 && <ReplySources sources={sources} />}

      {/* The actions row's room is kept while the reply streams, so nothing
          below it jumps when it arrives. */}
      {streaming && !elsewhere && text.length > 0 && (
        <div aria-hidden="true" className="mt-2 h-7 pointer-coarse:h-9" />
      )}

      {!streaming && content.length > 0 && (
        <div className="mt-2 flex h-7 items-center gap-3 pointer-coarse:h-9">
          {stopped && (
            <span className="px-1.5 text-xs text-faint">Stopped</span>
          )}
          <button
            type="button"
            onClick={() => void copy()}
            className="press flex items-center gap-1.5 rounded-md px-1.5 py-1 pointer-coarse:px-2.5 pointer-coarse:py-2 text-muted opacity-0 pointer-coarse:opacity-100 hover:bg-hover hover:text-ink focus-visible:opacity-100 group-hover/turn:opacity-100"
          >
            <Icon name={copied ? "check" : "copy"} className="h-3.5 w-3.5" />
            <span className="text-xs">{copied ? "Copied" : "Copy"}</span>
          </button>
          {stats && (
            <button
              type="button"
              onClick={() => setStatsOpen((open) => !open)}
              aria-expanded={statsOpen}
              className={`press flex items-center gap-1 rounded-md px-1.5 py-1 pointer-coarse:px-2.5 pointer-coarse:py-2 text-muted hover:bg-hover hover:text-ink focus-visible:opacity-100 group-hover/turn:opacity-100 pointer-coarse:opacity-100 ${statsOpen ? "opacity-100" : "opacity-0"}`}
            >
              <span className="text-xs">Stats for nerds</span>
              <Icon
                name="chevronDown"
                className={`h-3 w-3 transition-transform duration-200 ease-soft ${statsOpen ? "rotate-180" : ""}`}
              />
            </button>
          )}
          {modelName && (
            <span className="font-mono text-[12px] text-faint opacity-0 pointer-coarse:opacity-100 transition-opacity duration-200 group-hover/turn:opacity-100">
              {modelName}
            </span>
          )}
        </div>
      )}

      {stats && statsOpen && (
        <div className="animate-rise-in">
          <TurnStatsPanel stats={stats} />
        </div>
      )}
    </div>
  );
});
