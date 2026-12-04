import { useEffect, useRef } from "react";

/**
 * Closes a popover on an outside pointer press or Escape, and returns focus to
 * whatever opened it — the behaviour every menu in the app needs and none of
 * them should re-implement.
 *
 * `toggleRef` goes on the button that opens and closes the menu. A press on it
 * isn't an outside press: closing there would let the button's own click open
 * the menu straight back up, so a second click flickers instead of closing.
 */
export function useDismissable<
  Menu extends HTMLElement,
  Toggle extends HTMLElement = HTMLButtonElement,
>(open: boolean, onClose: () => void) {
  const menuRef = useRef<Menu>(null);
  const toggleRef = useRef<Toggle>(null);
  const triggerRef = useRef<Element | null>(null);

  useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement;

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (toggleRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onClose();
      if (triggerRef.current instanceof HTMLElement) triggerRef.current.focus();
    };

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  return { menuRef, toggleRef };
}
