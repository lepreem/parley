import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockGetAuthorizationUrlWithPKCE,
  mockAuthenticateWithCode,
  mockAuthenticateWithRefreshToken,
  mockRevokeSession,
} = vi.hoisted(() => ({
  mockGetAuthorizationUrlWithPKCE: vi.fn(),
  mockAuthenticateWithCode: vi.fn(),
  mockAuthenticateWithRefreshToken: vi.fn(),
  mockRevokeSession: vi.fn(),
}));

vi.mock("@workos-inc/node", () => ({
  WorkOS: class {
    userManagement = {
      authenticateWithCode: mockAuthenticateWithCode,
      authenticateWithRefreshToken: mockAuthenticateWithRefreshToken,
      getAuthorizationUrlWithPKCE: mockGetAuthorizationUrlWithPKCE,
      listUsers: vi.fn(),
      revokeSession: mockRevokeSession,
    };
  },
}));

import * as workos from "../../src/auth/workos";

const userId = "user_01AUTH";
const sessionId = "session_01AUTH";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("WorkOS auth sessions", () => {
  it("starts a sign-in with the state and verifier its callback needs", async () => {
    const started = {
      url: "https://workos.example/authorize",
      state: "state-1",
      codeVerifier: "verifier-1",
    };
    mockGetAuthorizationUrlWithPKCE.mockResolvedValueOnce(started);

    await expect(workos.startSignIn()).resolves.toEqual(started);
    expect(mockGetAuthorizationUrlWithPKCE).toHaveBeenCalledWith({
      provider: "authkit",
      redirectUri: workos.WORKOS_REDIRECT_URI,
      clientId: process.env.WORKOS_CLIENT_ID,
    });
  });

  it("returns the user and the tokens WorkOS issued", async () => {
    mockAuthenticateWithCode.mockResolvedValueOnce({
      user: { id: userId },
      accessToken: "workos-access-token",
      refreshToken: "workos-refresh-token",
    });

    await expect(
      workos.finishSignIn("oauth-code", "verifier-1"),
    ).resolves.toEqual({
      userId,
      accessToken: "workos-access-token",
      refreshToken: "workos-refresh-token",
    });
    expect(mockAuthenticateWithCode).toHaveBeenCalledWith({
      code: "oauth-code",
      codeVerifier: "verifier-1",
      clientId: process.env.WORKOS_CLIENT_ID,
    });
  });

  it("trades a refresh token for its user and the new tokens WorkOS issues", async () => {
    mockAuthenticateWithRefreshToken.mockResolvedValueOnce({
      user: { id: userId },
      accessToken: "access-2",
      refreshToken: "refresh-2",
    });

    await expect(workos.refreshTokens("refresh-1")).resolves.toEqual({
      userId,
      accessToken: "access-2",
      refreshToken: "refresh-2",
    });
    expect(mockAuthenticateWithRefreshToken).toHaveBeenCalledWith({
      refreshToken: "refresh-1",
      clientId: process.env.WORKOS_CLIENT_ID,
    });
  });

  it("revokes the selected WorkOS session", async () => {
    mockRevokeSession.mockResolvedValueOnce(undefined);

    await workos.endSession(sessionId);

    expect(mockRevokeSession).toHaveBeenCalledWith({ sessionId });
  });
});
