/**
 * Whether the main pointer is a finger: a phone or tablet. There, Return
 * belongs to the keyboard and focusing a field opens it, so the app leaves
 * both alone. CSS asks the same question with Tailwind's `pointer-coarse:`.
 */
export function isTouchScreen(): boolean {
  return window.matchMedia("(pointer: coarse)").matches;
}
