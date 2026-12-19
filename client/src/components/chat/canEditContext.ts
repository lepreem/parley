import { createContext } from "react";

/**
 * Whether a sent message can be edited right now: not while a turn in the
 * chat is still being answered. A context, read only by the edit controls,
 * so a reply starting or ending doesn't re-render every turn in the history.
 */
export const CanEditContext = createContext(false);
