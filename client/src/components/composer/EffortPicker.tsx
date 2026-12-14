import { useState } from "react";
import type { ChatModel, ReasoningEffort } from "../../api/models";
import { Icon } from "../ui/Icon";
import { useDismissable } from "../ui/useDismissable";

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  none: "No thinking",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

type EffortPickerProps = {
  /** The chosen model's levels. Nothing shows when it has none to choose. */
  reasoning: ChatModel["reasoning"];
  /** Null leaves it to the model. */
  value: ReasoningEffort | null;
  onChange: (effort: ReasoningEffort | null) => void;
};

export function EffortPicker({
  reasoning,
  value,
  onChange,
}: EffortPickerProps) {
  const [open, setOpen] = useState(false);
  const { menuRef, toggleRef } = useDismissable<HTMLDivElement>(open, () =>
    setOpen(false),
  );

  if (!reasoning) return null;

  const { defaultEffort } = reasoning;
  // What the model will actually use: no pick means its default.
  const current = value ?? defaultEffort;

  const option = (label: string, effort: ReasoningEffort | null) => (
    <button
      key={label}
      type="button"
      onClick={() => {
        // The default level clears the pick, so the next model chosen starts
        // on its own default rather than inheriting this one's.
        onChange(effort === defaultEffort ? null : effort);
        setOpen(false);
      }}
      className="flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-[13px] text-ink transition-colors hover:bg-hover"
    >
      <span className="truncate">{label}</span>
      {effort === current && (
        <Icon name="check" className="h-4 w-4 shrink-0 text-signal-ink" />
      )}
    </button>
  );

  return (
    // On a phone the menu hangs from the composer, so it can't run off the
    // right edge.
    <div className="shrink-0 sm:relative">
      <button
        ref={toggleRef}
        type="button"
        onClick={() => setOpen((isOpen) => !isOpen)}
        aria-label="Choose how hard the model thinks"
        aria-expanded={open}
        className="press flex items-center gap-1 rounded-lg px-2 py-1.5 text-[13px] text-muted hover:bg-hover hover:text-ink"
      >
        <Icon name="gauge" className="h-4 w-4 shrink-0" />
        {/* A phone's row is too narrow for both names; the model's matters more. */}
        <span className="hidden truncate sm:inline">
          {current ? EFFORT_LABELS[current] : "Default"}
        </span>
        <Icon name="chevronDown" className="h-3.5 w-3.5 shrink-0" />
      </button>

      {open && (
        <div
          ref={menuRef}
          className="absolute bottom-full left-0 z-30 mb-2 origin-bottom-left animate-pop-in sm:bottom-10 sm:mb-0 w-48 overflow-hidden rounded-xl border border-line bg-surface py-1 shadow-xl"
        >
          {/* A model that doesn't say what its default is has no level to mark. */}
          {!defaultEffort && option("Default", null)}
          {reasoning.efforts.map((effort) =>
            option(
              effort === defaultEffort
                ? `${EFFORT_LABELS[effort]} (default)`
                : EFFORT_LABELS[effort],
              effort,
            ),
          )}
          <p className="border-t border-line px-3 pb-1 pt-2 text-[12px] text-faint">
            More effort takes longer and uses more.
          </p>
        </div>
      )}
    </div>
  );
}
