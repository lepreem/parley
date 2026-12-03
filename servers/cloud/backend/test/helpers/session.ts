import { COOKIE_KEYS } from "../../src/cookies/session";
import { sign as signGuestToken } from "../../src/guest/token";
import { signAccessToken } from "./accessTokens";

/**
 * A session cookie for a guest, signed as the server signs one. Guests have
 * no `caddy_route`: Caddy sends them by address.
 */
export async function guestCookieHeader(guestUserId: string): Promise<string> {
  const { token } = await signGuestToken(guestUserId);
  return `${COOKIE_KEYS.session}=${token}`;
}

/** An account's session cookie, with the `caddy_route` set beside it. */
export async function sessionCookieHeader(
  userId: string,
  sessionId = "session_01TEST",
): Promise<string> {
  const token = await signAccessToken({
    userId,
    sessionId,
    expiresAtEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
  });
  return `${COOKIE_KEYS.session}=${token}; ${COOKIE_KEYS.caddyRoute}=${userId}`;
}

/**
 * Browsers always send Origin on unsafe methods, and csrf() in app.ts rejects
 * form-style requests that arrive without one. Tests have to model that, or
 * every POST and DELETE comes back 403 for reasons unrelated to what they
 * are asserting.
 */
export async function authedHeaders(
  userId: string,
  sessionId?: string,
): Promise<Record<string, string>> {
  return {
    Origin: process.env.CLIENT_URL!,
    Cookie: await sessionCookieHeader(userId, sessionId),
  };
}

/** What /auth/login leaves in the browser that starts a sign-in. */
export const SIGN_IN = { state: "state-test", codeVerifier: "verifier-test" };

/** The cookie holding it, as the browser sends it back on the callback. */
export function signInCookieHeader(signIn = SIGN_IN): string {
  return `${COOKIE_KEYS.signIn}=${encodeURIComponent(JSON.stringify(signIn))}`;
}

/** The callback as WorkOS sends that browser to it. */
export function callbackUrl(code = "test", state = SIGN_IN.state): string {
  return `http://localhost/auth/callback?code=${code}&state=${state}`;
}
