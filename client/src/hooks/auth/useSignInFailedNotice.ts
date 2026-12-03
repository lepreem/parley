import { useEffect } from "react";
import { useToast } from "../toast/useToast";

/** What the API's /auth/callback adds to the address when it refuses a sign-in. */
const PARAM = "sign_in";

/**
 * Read as the page loads, before a redirect to the app drops it. Module state
 * rather than a ref so it's told once: StrictMode runs the effect twice.
 */
let signInFailed =
  new URLSearchParams(window.location.search).get(PARAM) === "failed";

/**
 * Says so when the API sent the browser back from a sign-in it refused: one
 * that was cancelled, took too long, or was started in another browser.
 */
export function useSignInFailedNotice() {
  const { show } = useToast();

  useEffect(() => {
    if (!signInFailed) return;
    signInFailed = false;
    show({ kind: "error", message: "Sign-in didn't finish. Try again." });

    // So a reload doesn't say it again.
    const url = new URL(window.location.href);
    if (!url.searchParams.has(PARAM)) return;
    url.searchParams.delete(PARAM);
    window.history.replaceState(window.history.state, "", url);
  }, [show]);
}
