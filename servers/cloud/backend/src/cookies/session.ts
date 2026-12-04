import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { getEnv } from "../env";

export const COOKIE_KEYS = {
  session: "session",
  refresh: "refresh",
  caddyRoute: "caddy_route",
  signIn: "sign_in",
} as const;

/**
 * The API serves the client in production, so the cookie only ever travels
 * to its own site and `Lax` is enough. A browser won't send it with another
 * site's POST at all, which a third-party (`None`) cookie needed `csrf()` in
 * app.ts to make up for. Safari refuses third-party cookies outright.
 *
 * `Secure` in production only: locally the client and the API share
 * `localhost` over plain HTTP, where it would stop the cookie being stored.
 */
function sessionCookieOptions(path: string) {
  return {
    httpOnly: true,
    secure: getEnv().NODE_ENV === "production",
    sameSite: "Lax" as const,
    path,
  };
}

/**
 * Where the browser sends each cookie. The refresh token is only ever read
 * by the endpoint that spends it, so it goes there and nowhere else.
 *
 * `caddy_route` is for Caddy, not for the API: it holds the session's user
 * id, which Caddy hashes to pick the API instance (deploy/parley.caddy), so
 * every request of one user reaches the same instance. Caddy can't read the
 * id out of the session token, and the token changes on every refresh.
 * requireAuth checks it against the session, so it can't be pointed at
 * another user's instance.
 *
 * Guests don't get one, so Caddy sends them by address. Their chat limit
 * counts per address (guestChatTurn), and a new guest is one click away:
 * routed by user, one address's guests would be counted on several
 * instances.
 */
const AUTH_COOKIES = {
  session: { name: COOKIE_KEYS.session, path: "/" },
  refresh: { name: COOKIE_KEYS.refresh, path: "/auth/refresh" },
  caddyRoute: { name: COOKIE_KEYS.caddyRoute, path: "/" },
};

/**
 * How long the refresh cookie outlives the last visit. Every refresh sets it
 * again, so this is how long someone can stay away and come back signed in.
 * The access token and `caddy_route` have no max-age and go when the browser
 * closes; the next visit gets both back from this one. Without it the refresh
 * token went with them, and closing the browser, or a phone dropping a
 * backgrounded tab, signed the user out. WorkOS's own session length (its
 * dashboard, Authentication → Sessions) still caps it: a refresh token WorkOS
 * has ended is refused however long the cookie lasts.
 */
const REFRESH_COOKIE_SECONDS = 7 * 24 * 60 * 60;

/** Sets `caddy_route` to an account's user. */
export function setCaddyRouteCookie(c: Context, userId: string): void {
  const { caddyRoute } = AUTH_COOKIES;
  setCookie(c, caddyRoute.name, userId, sessionCookieOptions(caddyRoute.path));
}

export function clearCaddyRouteCookie(c: Context): void {
  const { caddyRoute } = AUTH_COOKIES;
  deleteCookie(c, caddyRoute.name, sessionCookieOptions(caddyRoute.path));
}

export function setAuthCookies(
  c: Context,
  tokens: { userId: string; accessToken: string; refreshToken: string },
): void {
  const { session, refresh } = AUTH_COOKIES;
  setCaddyRouteCookie(c, tokens.userId);
  setCookie(
    c,
    session.name,
    tokens.accessToken,
    sessionCookieOptions(session.path),
  );
  setCookie(c, refresh.name, tokens.refreshToken, {
    ...sessionCookieOptions(refresh.path),
    maxAge: REFRESH_COOKIE_SECONDS,
  });
}

/**
 * A guest has no refresh token, only the session cookie. It's kept for as
 * long as the session lasts, closed browser or not: losing it loses the
 * guest's chats. An account's `caddy_route` left behind goes, so the guest
 * is routed by address.
 */
export function setGuestCookie(
  c: Context,
  token: string,
  maxAgeSeconds: number,
): void {
  const { session } = AUTH_COOKIES;
  clearCaddyRouteCookie(c);
  setCookie(c, session.name, token, {
    ...sessionCookieOptions(session.path),
    maxAge: maxAgeSeconds,
  });
}

/**
 * The attributes have to match the ones the cookie was set with, or the
 * browser treats this as a different cookie and keeps the original.
 */
export function clearAuthCookies(c: Context): void {
  for (const { name, path } of Object.values(AUTH_COOKIES)) {
    deleteCookie(c, name, sessionCookieOptions(path));
  }
}

/**
 * What a sign-in in progress leaves in the browser that started it: the
 * `state` WorkOS hands back on the callback, and the PKCE verifier WorkOS
 * wants before it trades the callback's code for a session. A callback link
 * opened in any other browser has neither, so it signs nobody in.
 */
const signInSchema = z.object({
  state: z.string().min(1),
  codeVerifier: z.string().min(1),
});

type SignIn = z.infer<typeof signInSchema>;

/** Only the callback reads it. */
const SIGN_IN_COOKIE_PATH = "/auth/callback";

/** How long someone has to finish signing in at WorkOS. */
const SIGN_IN_SECONDS = 10 * 60;

/**
 * `Lax` still sends it on the callback: WorkOS returns the browser with a
 * top-level GET, which is what `Lax` lets through from another site.
 */
export function setSignInCookie(c: Context, signIn: SignIn): void {
  setCookie(c, COOKIE_KEYS.signIn, JSON.stringify(signIn), {
    ...sessionCookieOptions(SIGN_IN_COOKIE_PATH),
    maxAge: SIGN_IN_SECONDS,
  });
}

/** Null when this browser has no sign-in in progress. */
export function readSignInCookie(c: Context): SignIn | null {
  const value = getCookie(c, COOKIE_KEYS.signIn);
  if (!value) return null;
  try {
    return signInSchema.parse(JSON.parse(value));
  } catch {
    return null;
  }
}

export function clearSignInCookie(c: Context): void {
  deleteCookie(
    c,
    COOKIE_KEYS.signIn,
    sessionCookieOptions(SIGN_IN_COOKIE_PATH),
  );
}
