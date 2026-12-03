import type { Context } from "hono";
import { getCookie } from "hono/cookie";

import { getEnv } from "../env";
import { tierReport } from "@parley/contract/tiers";
import * as auth from "../auth";
import * as guest from "../guest";
import {
  clearAuthCookies,
  clearSignInCookie,
  COOKIE_KEYS,
  readSignInCookie,
  setAuthCookies,
  setGuestCookie,
  setSignInCookie,
} from "../cookies/session";
import { authed, verifySessionToken } from "../middleware/auth.middleware";

import * as data from "../data";
import { logger } from "@parley/server-kit/runtime/logger";

const log = logger.child({ controller: "auth" });

/**
 * Sends the browser to WorkOS to sign in, leaving it the cookie its callback
 * will be checked against.
 */
export async function handleLogin(c: Context) {
  const { url, state, codeVerifier } = await auth.startSignIn();
  setSignInCookie(c, { state, codeVerifier });
  return c.redirect(url);
}

/** When an access token expires, as the auth responses report it. */
function expiresAt(epochSeconds: number) {
  return new Date(epochSeconds * 1000).toISOString();
}

/**
 * Who is signed in, and when their access token expires, so the client can
 * refresh it before then. A guest's session can't be refreshed; it ends when
 * it expires.
 */
export const handleMe = authed.createHandlers(async (c) => {
  return c.json({
    userId: c.var.userId,
    expiresAt: expiresAt(c.var.sessionExpiresAtEpochSeconds),
    ...tierReport(c.var.tier),
  });
});

/** Whether the landing page can offer to chat without signing in. */
export function handleGuestStatus(c: Context) {
  return c.json({ enabled: guest.enabled() });
}

/**
 * Starts a guest session: a new user, under an id of this server's own, and
 * the session cookie that names them. A request that already has a session,
 * a second click say, gets that one back rather than another guest.
 */
export async function handleGuestSignIn(c: Context) {
  if (!guest.enabled())
    return c.json({ message: "Guest chat isn't available" }, 404);

  const existing = getCookie(c, COOKIE_KEYS.session);
  if (existing) {
    try {
      const session = await verifySessionToken(existing);
      return c.json({
        userId: session.userId,
        expiresAt: expiresAt(session.expiresAtEpochSeconds),
        ...tierReport(session.tier),
      });
    } catch {
      // An expired or foreign token: start a new guest.
    }
  }

  const { userId, token, expiresAtEpochSeconds } = await guest.start();
  setGuestCookie(c, token, guest.SESSION_SECONDS);
  return c.json({
    userId,
    expiresAt: expiresAt(expiresAtEpochSeconds),
    ...tierReport("guest"),
  });
}

/**
 * Trades the refresh cookie for a new access token and refresh token, and
 * answers who the session is for and when the new access token expires, so
 * the client can refresh again before it does. A refresh token WorkOS turns
 * down means the session is over: both cookies are cleared and the answer
 * is a 401, which the client reads as signed out.
 *
 * WorkOS spends the old refresh token as it answers, so the new cookies are
 * set before anything else can fail: losing them would sign the user out.
 */
export async function handleRefresh(c: Context) {
  const refreshToken = getCookie(c, COOKIE_KEYS.refresh);
  if (!refreshToken) return c.json({ message: "Unauthorized" }, 401);

  let tokens: Awaited<ReturnType<typeof auth.refresh>>;
  try {
    tokens = await auth.refresh(refreshToken);
  } catch (error) {
    if (!(error instanceof auth.RefreshRefused)) throw error;
    log.debug("WorkOS refused a refresh token", {
      error: String(error.cause),
    });
    clearAuthCookies(c);
    return c.json({ message: "Unauthorized" }, 401);
  }

  setAuthCookies(c, tokens);
  return c.json({
    userId: tokens.userId,
    expiresAt: expiresAt(auth.readExpiry(tokens.accessToken)),
    // Only WorkOS sessions refresh.
    ...tierReport("free"),
  });
}

export async function handleLogout(c: Context) {
  const token = getCookie(c, COOKIE_KEYS.session);
  clearAuthCookies(c);

  if (!token) return c.json(null, 200);

  // The token has usually expired by the time someone logs out; it's still
  // what names the session to end.
  let sessionId: string;
  try {
    ({ sessionId } = await auth.verify(token, { allowExpired: true }));
  } catch {
    return c.json(null, 200);
  }

  try {
    await auth.endSession(sessionId);
  } catch (error) {
    log.error("Failed to revoke WorkOS session", error);
  }

  return c.json(null, 200);
}

/**
 * Back to the client, which tells the person to try again. A callback is a
 * page someone lands on, so it never answers with JSON.
 */
function signInFailed(c: Context, reason: string) {
  log.warn("Refused a sign-in callback", { reason });
  const url = new URL(getEnv().CLIENT_URL);
  url.searchParams.set("sign_in", "failed");
  return c.redirect(url.toString());
}

/**
 * Where WorkOS returns the browser once someone has signed in. Only the
 * browser that started the sign-in can finish it: the `state` has to match
 * the cookie /auth/login left, and WorkOS wants that cookie's verifier for
 * the code. Without the check, a callback link sent to someone else would sign
 * them in to the sender's account and move their guest chats into it.
 *
 * The cookie is spent either way, like the code.
 */
export async function handleCallback(c: Context) {
  const code = c.req.query("code");
  const signIn = readSignInCookie(c);
  clearSignInCookie(c);

  // WorkOS returns here without a code when the sign-in was cancelled.
  if (!code) return signInFailed(c, "no code");
  if (!signIn) return signInFailed(c, "no sign-in in progress");
  if (c.req.query("state") !== signIn.state)
    return signInFailed(c, "state mismatch");

  let session: Awaited<ReturnType<typeof auth.finishSignIn>>;
  try {
    session = await auth.finishSignIn(code, signIn.codeVerifier);
  } catch (error) {
    if (!(error instanceof auth.SignInRefused)) throw error;
    return signInFailed(c, "WorkOS refused the code");
  }
  const { userId, accessToken, refreshToken } = session;

  await data.users.ensureUser(userId);
  await guest.moveToAccount(getCookie(c, COOKIE_KEYS.session), userId);
  setAuthCookies(c, { userId, accessToken, refreshToken });

  return c.redirect(getEnv().CLIENT_URL);
}
