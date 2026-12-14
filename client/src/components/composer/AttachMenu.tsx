import { useRef, useState, type ChangeEvent } from "react";
import { IMAGE_ACCEPT, MEDIA_ACCEPT } from "../../media/fileKind";
import { Icon } from "../ui/Icon";
import { useDismissable } from "../ui/useDismissable";

type AttachMenuProps = {
  onAddFiles: (files: File[]) => void;
  onBrowseSources: () => void;
  useCaptionsIfAvailable: boolean;
  /** The server only takes captions, so the box stays ticked. */
  captionsRequired: boolean;
  onUseCaptionsChange: (use: boolean) => void;
};

export function AttachMenu({
  onAddFiles,
  onBrowseSources,
  useCaptionsIfAvailable,
  captionsRequired,
  onUseCaptionsChange,
}: AttachMenuProps) {
  const [open, setOpen] = useState(false);
  const { menuRef, toggleRef } = useDismissable<HTMLDivElement>(open, () =>
    setOpen(false),
  );
  const imageInputRef = useRef<HTMLInputElement>(null);
  const mediaInputRef = useRef<HTMLInputElement>(null);

  const handlePicked = (event: ChangeEvent<HTMLInputElement>) => {
    onAddFiles(Array.from(event.target.files ?? []));
    event.target.value = "";
    setOpen(false);
  };

  return (
    <div className="relative shrink-0">
      <input
        ref={imageInputRef}
        type="file"
        accept={IMAGE_ACCEPT}
        multiple
        onChange={handlePicked}
        className="sr-only"
        tabIndex={-1}
      />
      <input
        ref={mediaInputRef}
        type="file"
        accept={MEDIA_ACCEPT}
        multiple
        onChange={handlePicked}
        className="sr-only"
        tabIndex={-1}
      />

      <button
        ref={toggleRef}
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-label="Add a source"
        aria-expanded={open}
        className="press rounded-lg p-2 text-muted hover:bg-hover hover:text-ink"
      >
        <Icon name="plus" className="h-5 w-5" />
      </button>

      {open && (
        <div
          ref={menuRef}
          className="absolute bottom-12 left-0 z-30 origin-bottom-left animate-pop-in w-64 overflow-hidden rounded-xl border border-line bg-surface shadow-lg"
        >
          <button
            type="button"
            onClick={() => imageInputRef.current?.click()}
            className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm transition-colors hover:bg-hover"
          >
            <Icon name="image" className="h-4 w-4 text-muted" />
            Photos
          </button>
          <button
            type="button"
            onClick={() => mediaInputRef.current?.click()}
            className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm transition-colors hover:bg-hover"
          >
            <Icon name="waveform" className="h-4 w-4 text-muted" />
            Audio or video
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onBrowseSources();
            }}
            className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm transition-colors hover:bg-hover"
          >
            <Icon name="library" className="h-4 w-4 text-muted" />
            Browse sources…
          </button>

          <div className="border-t border-line px-3 py-2.5">
            <label className="flex items-start gap-2 text-xs text-ink">
              <input
                type="checkbox"
                checked={useCaptionsIfAvailable}
                disabled={captionsRequired}
                onChange={(event) => onUseCaptionsChange(event.target.checked)}
                className="mt-0.5"
              />
              <span>
                Use YouTube captions when a video has them
                <span className="block text-[12px] leading-snug text-faint">
                  {captionsRequired
                    ? "Always on for now: Parley can only use a video's captions. For one without captions, upload its audio or video file."
                    : "Instant, but rougher than transcribing."}
                </span>
              </span>
            </label>
            <p className="pt-1.5 text-[12px] leading-snug text-faint">
              Applies to sources you add from now on.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
