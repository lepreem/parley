import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  authGuestEndpoint,
  authLogoutEndpoint,
  authMeEndpoint,
} from "../../config";
import {
  onSessionChange,
  parseSession,
  refreshSession,
  rememberedSession,
  rememberSession,
  type Session,
} from "../../api/session";
import { forgetMessages } from "../../lib/queryClient";
import { sendRouted } from "../../api/http";
import type { Capabilities } from "@parley/contract/tiers";
import { AuthContext, type AuthUser } from "./context";

/**
 * How long before the access token expires it's refreshed, so requests don't
 * find it expired. A request that still does, after the tab slept through
 * the timer for instance, refreshes on its 401 instead.
 */
const REFRESH_AHEAD_MS = 60_000;

async function fetchSession(
  remembered: Session | null,
): Promise<Session | null> {
  // An access token known to have expired goes straight to a refresh, rather
  // than hearing so from /auth/me first. A guest's has nothing to refresh
  // with, and gets its answer from /auth/me.
  if (
    remembered &&
    remembered.tier !== "guest" &&
    remembered.expiresAt <= Date.now()
  ) {
    return refreshSession();
  }
  const res = await sendRouted(() =>
    fetch(authMeEndpoint(), { credentials: "include" }),
  );
  // The access token has usually expired since the last visit.
  if (res.status === 401) return refreshSession();
  if (!res.ok) throw new Error("Failed to load session");
  return parseSession(await res.json());
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // Someone who was signed in last time sees the app straight away, drawn
  // from what this browser kept, while the API confirms the session. If it
  // has ended they're sent to the landing page then, as they would have been.
  const [remembered] = useState(rememberedSession);
  const [session, setSession] = useState<Session | null>(remembered);
  const [loading, setLoading] = useState(!remembered);

  const confirm = useCallback(async (known: Session | null) => {
    try {
      setSession(await fetchSession(known));
    } catch {
      setSession(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    await confirm(null);
  }, [confirm]);

  const signOut = useCallback(async () => {
    await fetch(authLogoutEndpoint(), {
      method: "POST",
      credentials: "include",
    });
    setSession(null);
    setLoading(false);
  }, []);

  useEffect(() => {
    void confirm(remembered);
  }, [confirm, remembered]);

  // Kept for the next visit, or forgotten with the person's chats once the
  // session is over.
  useEffect(() => {
    if (loading) return;
    rememberSession(session);
    if (!session) forgetMessages();
  }, [session, loading]);

  // A refresh started anywhere, by a request's 401 or the timer below,
  // moves the session on, or ends it.
  useEffect(() => onSessionChange(setSession), []);

  useEffect(() => {
    // A guest's session has nothing to refresh it with, and its month is
    // past what setTimeout can wait: the timer would fire at once.
    if (!session || session.tier === "guest") return;
    const timer = setTimeout(
      () => {
        // A failure leaves the next request's 401 to refresh.
        refreshSession().catch(() => undefined);
      },
      Math.max(0, session.expiresAt - Date.now() - REFRESH_AHEAD_MS),
    );
    return () => clearTimeout(timer);
  }, [session]);

  // Only a different user is a new user: a refresh keeps the same object.
  const continueAsGuest = useCallback(async () => {
    const res = await fetch(authGuestEndpoint(), {
      method: "POST",
      credentials: "include",
    });
    if (!res.ok) throw new Error("Couldn't start a guest chat");
    setSession(parseSession(await res.json()));
  }, []);

  // Only a different user is a new user: a refresh keeps the same object.
  const userId = session?.userId;
  const tier = session?.tier;
  // By value: every refresh parses a new capabilities object.
  const capabilitiesJson = session ? JSON.stringify(session.capabilities) : "";
  const user = useMemo<AuthUser | null>(
    () =>
      userId && tier
        ? {
            userId,
            tier,
            capabilities: JSON.parse(capabilitiesJson) as Capabilities,
          }
        : null,
    [userId, tier, capabilitiesJson],
  );

  return (
    <AuthContext.Provider
      value={{ user, loading, refresh, signOut, continueAsGuest }}
    >
      {children}
    </AuthContext.Provider>
  );
}
