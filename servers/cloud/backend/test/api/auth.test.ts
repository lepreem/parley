import { tierReport } from "@parley/contract/tiers";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { generateKeyPair, SignJWT } from "jose";

const MOCK_WORKOS_URL = "https://workos.example/authorize";
const userId = "user_01CALLBACK";
const sessionId = "session_01CALLBACK";

const {
  mockStartSignIn,
  mockGetAuthSessionFromCode,
  mockRevokeAuthSession,
  mockRefreshAuthSession,
  mockInsert,
} = vi.hoisted(() => ({
  mockStartSignIn: vi.fn(),
  mockGetAuthSessionFromCode: vi.fn(),
  mockRevokeAuthSession: vi.fn(),
  mockRefreshAuthSession: vi.fn(),
  mockInsert: vi.fn(),
}));

vi.mock("../../src/auth/workos", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/auth/workos")>();
  return {
    ...actual,
    startSignIn: mockStartSignIn,
    finishSignIn: mockGetAuthSessionFromCode,
    endSession: mockRevokeAuthSession,
    refreshTokens: mockRefreshAuthSession,
  };
});

vi.mock("../../src/db", async () => ({
  db: { insert: mockInsert },
  ...(await import("../helpers/dbTableStubs")).tableStubs,
}));

import { createApp } from "../../src/app";
import {
  authedHeaders,
  callbackUrl,
  SIGN_IN,
  signInCookieHeader,
} from "../helpers/session";
import { signAccessToken } from "../helpers/accessTokens";
import { WORKOS_REDIRECT_URI } from "../../src/auth/workos";
import { COOKIE_KEYS } from "../../src/cookies/session";

describe("GET /auth/me", () => {
  it("returns 401 without a session cookie", async () => {
    const res = await (await createApp()).request("http://localhost/auth/me");
    expect(res.status).toBe(401);
  });

  it("returns 401 for an invalid session cookie", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/auth/me", {
      headers: { Cookie: `${COOKIE_KEYS.session}=not.a.valid.jwt` },
    });
    expect(res.status).toBe(401);
  });

  it("returns the user and when their access token expires", async () => {
    const expiresAtEpochSeconds = Math.floor(Date.now() / 1000) + 300;
    const token = await signAccessToken({
      userId: "user_01TEST",
      sessionId,
      expiresAtEpochSeconds,
    });

    const res = await (
      await createApp()
    ).request("http://localhost/auth/me", {
      headers: {
        Cookie: `${COOKIE_KEYS.session}=${token}; ${COOKIE_KEYS.caddyRoute}=user_01TEST`,
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: "user_01TEST",
      expiresAt: new Date(expiresAtEpochSeconds * 1000).toISOString(),
      ...tierReport("free"),
    });
  });

  describe("the caddy_route cookie Caddy routes by", () => {
    async function me(routeCookie?: string) {
      const token = await signAccessToken({
        userId: "user_01TEST",
        sessionId,
        expiresAtEpochSeconds: Math.floor(Date.now() / 1000) + 300,
      });
      const cookies = [`${COOKIE_KEYS.session}=${token}`];
      if (routeCookie !== undefined) {
        cookies.push(`${COOKIE_KEYS.caddyRoute}=${routeCookie}`);
      }
      return (await createApp()).request("http://localhost/auth/me", {
        headers: { Cookie: cookies.join("; ") },
      });
    }

    it.each([
      ["missing", undefined],
      ["another user's", "user_02OTHER"],
    ])(
      "refuses a request whose routing cookie is %s, setting the right one",
      async (_, routeCookie) => {
        const res = await me(routeCookie);

        expect(res.status).toBe(421);
        const route = res.headers
          .getSetCookie()
          .find((header) => header.startsWith(`${COOKIE_KEYS.caddyRoute}=`));
        expect(route).toMatch(/^caddy_route=user_01TEST;.*Path=\/;/);
        expect(route).not.toContain("Max-Age");
      },
    );

    it("lets a request through once the cookie names the session's user", async () => {
      expect((await me("user_01TEST")).status).toBe(200);
    });
  });
});

const EXPECTED_CALLBACK_PATH = "/auth/callback";

describe("OAuth callback URL", () => {
  it("WorkOS redirectUri path matches auth router callback", () => {
    const { pathname } = new URL(WORKOS_REDIRECT_URI);
    expect(pathname).toBe(EXPECTED_CALLBACK_PATH);
  });
});

describe("GET /auth/login", () => {
  beforeEach(() => {
    mockStartSignIn.mockResolvedValue({ url: MOCK_WORKOS_URL, ...SIGN_IN });
  });

  it("redirects to the WorkOS authorization URL", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/auth/login", {
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(MOCK_WORKOS_URL);
    expect(mockStartSignIn).toHaveBeenCalledTimes(1);
  });

  it("leaves the browser the cookie its callback is checked against", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/auth/login", {
      redirect: "manual",
    });

    const [cookie] = res.headers.getSetCookie();
    expect(cookie).toMatch(
      new RegExp(
        `^${signInCookieHeader().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")};`,
      ),
    );
    expect(cookie).toMatch(/Max-Age=600;/);
    expect(cookie).toMatch(/Path=\/auth\/callback;/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
  });
});

describe("GET /auth/callback", () => {
  const FAILED = "http://localhost:5173/?sign_in=failed";

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSessionFromCode.mockResolvedValue({
      userId,
      accessToken: "workos-access-token",
      refreshToken: "workos-refresh-token",
    });
    mockInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    });
  });

  const callback = (url: string, cookie?: string) =>
    createApp().then((app) =>
      app.request(url, {
        redirect: "manual",
        ...(cookie ? { headers: { Cookie: cookie } } : {}),
      }),
    );

  /** Sent back to the client signed out, with nothing asked of WorkOS. */
  function expectRefused(res: Response) {
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(FAILED);
    expect(mockGetAuthSessionFromCode).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
    expect(
      res.headers
        .getSetCookie()
        .some((cookie) => cookie.startsWith(`${COOKIE_KEYS.session}=`)),
    ).toBe(false);
  }

  it("sends a cancelled sign-in back to the client", async () => {
    expectRefused(
      await callback(
        "http://localhost/auth/callback?error=access_denied",
        signInCookieHeader(),
      ),
    );
  });

  // A callback link sent to someone else: their browser never started it.
  it("refuses a callback from a browser that didn't start the sign-in", async () => {
    expectRefused(await callback(callbackUrl("oauth_code_123")));
  });

  it("refuses a callback whose state isn't the one this browser started with", async () => {
    expectRefused(
      await callback(
        callbackUrl("oauth_code_123", "someone-elses-state"),
        signInCookieHeader(),
      ),
    );
  });

  it("refuses a callback with no state", async () => {
    expectRefused(
      await callback(
        "http://localhost/auth/callback?code=oauth_code_123",
        signInCookieHeader(),
      ),
    );
  });

  it("refuses a cookie that isn't a sign-in", async () => {
    expectRefused(
      await callback(
        callbackUrl("oauth_code_123"),
        `${COOKIE_KEYS.signIn}=not-json`,
      ),
    );
  });

  it("sends a code WorkOS turns down back to the client", async () => {
    mockGetAuthSessionFromCode.mockRejectedValue(
      Object.assign(new Error("invalid_grant"), { status: 400 }),
    );

    const res = await callback(
      callbackUrl("oauth_code_123"),
      signInCookieHeader(),
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(FAILED);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("fails when WorkOS doesn't answer", async () => {
    mockGetAuthSessionFromCode.mockRejectedValue(
      Object.assign(new Error("WorkOS unavailable"), { status: 503 }),
    );

    const res = await callback(
      callbackUrl("oauth_code_123"),
      signInCookieHeader(),
    );

    expect(res.status).toBe(500);
  });

  it("exchanges code, sets session cookie, and redirects to client", async () => {
    const res = await callback(
      callbackUrl("oauth_code_123"),
      signInCookieHeader(),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("http://localhost:5173");
    expect(mockGetAuthSessionFromCode).toHaveBeenCalledWith(
      "oauth_code_123",
      SIGN_IN.codeVerifier,
    );
    expect(mockInsert).toHaveBeenCalledTimes(1);
    const cookies = res.headers.getSetCookie();
    expect(cookies).toContainEqual(
      expect.stringMatching(
        new RegExp(`^${COOKIE_KEYS.session}=workos-access-token;.*Path=/;`),
      ),
    );
    // Sent only to the endpoint that spends it, and kept for a week, closed
    // browser or not, so the next visit can get a new access token.
    expect(cookies).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^${COOKIE_KEYS.refresh}=workos-refresh-token;.*Max-Age=604800;.*Path=/auth/refresh;`,
        ),
      ),
    );
    // The access token goes when the browser closes.
    const session = cookies.find((cookie) =>
      cookie.startsWith(`${COOKIE_KEYS.session}=`),
    );
    expect(session).not.toMatch(/Max-Age|Expires/);
  });

  // Spent like the code: a second callback can't reuse it.
  it("clears the sign-in cookie whether or not the sign-in worked", async () => {
    const cleared = expect.stringMatching(
      new RegExp(`^${COOKIE_KEYS.signIn}=;.*Max-Age=0;.*Path=/auth/callback`),
    );

    const worked = await callback(
      callbackUrl("oauth_code_123"),
      signInCookieHeader(),
    );
    expect(worked.headers.getSetCookie()).toContainEqual(cleared);

    const refused = await callback(
      callbackUrl("oauth_code_123", "someone-elses-state"),
      signInCookieHeader(),
    );
    expect(refused.headers.getSetCookie()).toContainEqual(cleared);
  });
});

describe("POST /auth/refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Refresh results are kept per refresh token, so each test spends its own. */
  const refresh = async (refreshToken?: string) =>
    (await createApp()).request("http://localhost/auth/refresh", {
      method: "POST",
      headers: {
        Origin: process.env.CLIENT_URL!,
        ...(refreshToken && {
          Cookie: `${COOKIE_KEYS.refresh}=${refreshToken}`,
        }),
      },
    });

  // SameSite=Lax already keeps the cookie off another site's POST; this is
  // the check that holds even if a browser sends it anyway.
  it("refuses a refresh from another site", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/auth/refresh", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        Cookie: `${COOKIE_KEYS.refresh}=refresh-cross-site`,
      },
    });

    expect(res.status).toBe(403);
    expect(mockRefreshAuthSession).not.toHaveBeenCalled();
  });

  it("returns 401 without a refresh cookie", async () => {
    const res = await refresh();

    expect(res.status).toBe(401);
    expect(mockRefreshAuthSession).not.toHaveBeenCalled();
  });

  it("sets both new tokens and says when the access token expires", async () => {
    const expiresAtEpochSeconds = Math.floor(Date.now() / 1000) + 300;
    const accessToken = await signAccessToken({
      userId,
      sessionId,
      expiresAtEpochSeconds,
    });
    mockRefreshAuthSession.mockResolvedValue({
      userId,
      accessToken,
      refreshToken: "refresh-after-success",
    });

    const res = await refresh("refresh-before-success");

    expect(res.status).toBe(200);
    expect(mockRefreshAuthSession).toHaveBeenCalledWith(
      "refresh-before-success",
    );
    expect(await res.json()).toEqual({
      userId,
      expiresAt: new Date(expiresAtEpochSeconds * 1000).toISOString(),
      ...tierReport("free"),
    });
    const cookies = res.headers.getSetCookie();
    expect(cookies).toContainEqual(
      expect.stringMatching(
        new RegExp(`^${COOKIE_KEYS.session}=${accessToken};`),
      ),
    );
    expect(cookies).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^${COOKIE_KEYS.refresh}=refresh-after-success;.*Max-Age=604800;.*Path=/auth/refresh;`,
        ),
      ),
    );
  });

  it("sets the new tokens without fetching WorkOS's signing keys", async () => {
    // Signed with a key the API doesn't know, so verifying it would fail as
    // it would while WorkOS's keys can't be fetched.
    const { privateKey } = await generateKeyPair("RS256");
    const expiresAtEpochSeconds = Math.floor(Date.now() / 1000) + 300;
    const accessToken = await new SignJWT({ sub: userId, sid: sessionId })
      .setProtectedHeader({ alg: "RS256", kid: "unknown-key" })
      .setExpirationTime(expiresAtEpochSeconds)
      .sign(privateKey);
    mockRefreshAuthSession.mockResolvedValue({
      userId,
      accessToken,
      refreshToken: "refresh-after-unverified",
    });

    const res = await refresh("refresh-before-unverified");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId,
      expiresAt: new Date(expiresAtEpochSeconds * 1000).toISOString(),
      ...tierReport("free"),
    });
    expect(res.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(
        new RegExp(`^${COOKIE_KEYS.refresh}=refresh-after-unverified;`),
      ),
    );
  });

  it("signs the user out when WorkOS turns the refresh token down", async () => {
    mockRefreshAuthSession.mockRejectedValue(
      Object.assign(new Error("invalid_grant"), { status: 400 }),
    );

    const res = await refresh("refresh-rejected");

    expect(res.status).toBe(401);
    const cookies = res.headers.getSetCookie();
    expect(cookies).toContainEqual(
      expect.stringMatching(new RegExp(`^${COOKIE_KEYS.session}=;.*Max-Age=0`)),
    );
    expect(cookies).toContainEqual(
      expect.stringMatching(new RegExp(`^${COOKIE_KEYS.refresh}=;.*Max-Age=0`)),
    );
  });

  it("keeps the cookies when WorkOS fails to answer", async () => {
    mockRefreshAuthSession.mockRejectedValue(
      Object.assign(new Error("WorkOS unavailable"), { status: 503 }),
    );

    const res = await refresh("refresh-during-outage");

    expect(res.status).toBe(500);
    expect(res.headers.getSetCookie()).toEqual([]);
  });
});

describe("POST /auth/logout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRevokeAuthSession.mockResolvedValue(undefined);
  });

  it("revokes the WorkOS session and clears both cookies", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/auth/logout", {
      method: "POST",
      headers: await authedHeaders("user_01TEST", sessionId),
    });
    expect(res.status).toBe(200);
    expect(mockRevokeAuthSession).toHaveBeenCalledWith(sessionId);
    const cookies = res.headers.getSetCookie();
    expect(cookies).toContainEqual(
      expect.stringMatching(
        new RegExp(`^${COOKIE_KEYS.session}=;.*Max-Age=0;.*Path=/;`),
      ),
    );
    expect(cookies).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^${COOKIE_KEYS.refresh}=;.*Max-Age=0;.*Path=/auth/refresh;`,
        ),
      ),
    );
  });

  it("ends the session of an access token that has already expired", async () => {
    const token = await signAccessToken({
      userId: "user_01TEST",
      sessionId,
      expiresAtEpochSeconds: Math.floor(Date.now() / 1000) - 600,
    });

    const res = await (
      await createApp()
    ).request("http://localhost/auth/logout", {
      method: "POST",
      headers: {
        Origin: process.env.CLIENT_URL!,
        Cookie: `${COOKIE_KEYS.session}=${token}`,
      },
    });

    expect(res.status).toBe(200);
    expect(mockRevokeAuthSession).toHaveBeenCalledWith(sessionId);
  });

  it("remains successful without a session cookie", async () => {
    const res = await (
      await createApp()
    ).request("http://localhost/auth/logout", {
      method: "POST",
      headers: { Origin: process.env.CLIENT_URL! },
    });

    expect(res.status).toBe(200);
    expect(mockRevokeAuthSession).not.toHaveBeenCalled();
    expect(res.headers.get("Set-Cookie")?.toLowerCase()).toMatch(
      /max-age=0|expires=/,
    );
  });

  it("still clears the local session when WorkOS revocation fails", async () => {
    mockRevokeAuthSession.mockRejectedValueOnce(
      new Error("WorkOS unavailable"),
    );

    const res = await (
      await createApp()
    ).request("http://localhost/auth/logout", {
      method: "POST",
      headers: await authedHeaders("user_01TEST", sessionId),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")?.toLowerCase()).toMatch(
      /max-age=0|expires=/,
    );
  });
});
