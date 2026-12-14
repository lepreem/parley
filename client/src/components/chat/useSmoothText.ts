import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { revealCut } from "./revealCut";

/**
 * How far the reveal trails the stream, as a time constant: each frame shows
 * this share of what's waiting. Replies arrive in bursts every ~100ms; 140ms
 * spreads each burst over the gap before the next without falling behind.
 */
const LAG_MS = 140;

/** A floor on the pace, so the last few words don't crawl in. */
const MIN_CHARS_PER_MS = 0.1;

/**
 * How long a live reveal's progress stays good for: covers the gap between
 * a reply's last words and the stored message replacing it.
 */
const HANDOFF_MS = 3000;

/**
 * How far each live reveal has got, by its handoff key, updated as it goes.
 * The stored message that replaces a streamed reply mounts in the same
 * render that drops the streaming turn, before that turn could hand anything
 * over at unmount, so it reads the progress published here instead.
 */
const handoffs = new Map<string, { shown: string; at: number }>();

function readHandoff(key: string | undefined, text: string): number | null {
  if (!key) return null;
  const handoff = handoffs.get(key);
  if (!handoff || performance.now() - handoff.at > HANDOFF_MS) return null;
  return text.startsWith(handoff.shown) ? handoff.shown.length : null;
}

const reducedMotion =
  typeof window === "undefined"
    ? null
    : window.matchMedia("(prefers-reduced-motion: reduce)");

function subscribeReducedMotion(onChange: () => void) {
  reducedMotion?.addEventListener("change", onChange);
  return () => reducedMotion?.removeEventListener("change", onChange);
}

function prefersReducedMotion() {
  return reducedMotion?.matches ?? false;
}

/**
 * `text` as it should read right now while it grows: revealed a few words a
 * frame at a steady pace instead of in the bursts it arrives in, and never
 * between the halves of a markdown span. Text that's there when this mounts
 * shows at once. Only the component using this re-renders per frame.
 *
 * `live` is for text still being written: its last line can hold back a
 * span until it closes. Finished text reveals to its end whatever it holds.
 * `handoffKey` names a reply across the unmount of its streaming turn and
 * the mount of its stored one, so the reveal carries on through the swap.
 * With reduced motion, text shows as it arrives.
 */
export function useSmoothText(
  text: string,
  { live, handoffKey }: { live: boolean; handoffKey?: string | undefined },
): string {
  const reduced = useSyncExternalStore(
    subscribeReducedMotion,
    prefersReducedMotion,
    () => false,
  );
  const [shownLength, setShownLength] = useState(
    () => (live ? null : readHandoff(handoffKey, text)) ?? text.length,
  );
  /** Where the reveal is, in fractional characters. */
  const position = useRef(shownLength);

  useEffect(() => {
    if (reduced) {
      position.current = text.length;
      return;
    }
    position.current = Math.min(position.current, text.length);
    if (position.current >= text.length && !live) return;

    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const elapsed = Math.min(now - last, 64);
      last = now;
      const backlog = text.length - position.current;
      position.current += Math.min(
        backlog,
        Math.max(
          backlog * (1 - Math.exp(-elapsed / LAG_MS)),
          elapsed * MIN_CHARS_PER_MS,
        ),
      );
      const cut = revealCut(text, Math.floor(position.current), live);
      // Never takes back what's shown: text that only grows reads steadily.
      setShownLength((shownNow) =>
        Math.max(Math.min(shownNow, text.length), cut),
      );
      if (position.current < text.length) {
        frame = requestAnimationFrame(tick);
      }
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [text, live, reduced]);

  const shown = reduced ? text : text.slice(0, shownLength);

  // A live reveal publishes how far it's got; the stored message that picks
  // it up spends it, so a later visit to the chat doesn't replay the end.
  useEffect(() => {
    if (!handoffKey) return;
    if (live) handoffs.set(handoffKey, { shown, at: performance.now() });
    else handoffs.delete(handoffKey);
  }, [handoffKey, live, shown]);

  return shown;
}
