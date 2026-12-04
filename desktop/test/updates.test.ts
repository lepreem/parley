import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assetFor,
  download,
  signedRelease,
  verifyManifest,
} from "../src/updates";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const sha = "a".repeat(64);
const manifest = (version: string) =>
  Buffer.from(
    JSON.stringify({ version, files: { "Parley-mac-arm64.dmg": sha } }),
  );
const signed = (bytes: Buffer, key = privateKey) =>
  sign(null, bytes, key).toString("base64");

describe("verifyManifest", () => {
  it("takes a manifest signed by the release key", () => {
    const bytes = manifest("0.2.0");
    expect(verifyManifest(bytes, signed(bytes), publicKey).version).toBe(
      "0.2.0",
    );
  });

  it("refuses another key's signature", () => {
    const bytes = manifest("0.2.0");
    const other = generateKeyPairSync("ed25519").privateKey;
    expect(() =>
      verifyManifest(bytes, signed(bytes, other), publicKey),
    ).toThrow("isn't signed");
  });

  it("refuses a manifest changed after signing", () => {
    const signature = signed(manifest("0.2.0"));
    expect(() =>
      verifyManifest(manifest("0.3.0"), signature, publicKey),
    ).toThrow("isn't signed");
  });

  it("refuses a signed manifest that's malformed", () => {
    const bytes = Buffer.from(
      JSON.stringify({ version: "0.2.0", files: { a: "nope" } }),
    );
    expect(() => verifyManifest(bytes, signed(bytes), publicKey)).toThrow(
      "malformed",
    );
  });
});

describe("signedRelease", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("refuses anything not signed by Parley's own key", async () => {
    const bytes = manifest("0.2.0");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (url: string) =>
          new Response(url.endsWith(".sig") ? signed(bytes) : bytes),
      ),
    );
    await expect(signedRelease("v0.2.0", "0.1.0")).rejects.toThrow(
      "isn't signed",
    );
  });
});

describe("assetFor", () => {
  it("names the build electron-builder makes for this computer", () => {
    expect(assetFor("darwin", "arm64", false)).toBe("Parley-mac-arm64.dmg");
    expect(assetFor("darwin", "x64", false)).toBeUndefined();
    expect(assetFor("win32", "x64", false)).toBe("Parley-windows-x64.exe");
    expect(assetFor("linux", "x64", true)).toBe("Parley-linux-x86_64.AppImage");
    expect(assetFor("linux", "x64", false)).toBe("Parley-linux-amd64.deb");
    expect(assetFor("linux", "arm64", false)).toBe("Parley-linux-arm64.deb");
    expect(assetFor("win32", "arm64", false)).toBeUndefined();
  });
});

describe("download", () => {
  afterEach(() => vi.unstubAllGlobals());
  const body = Buffer.from("the new build");
  const destination = () =>
    path.join(mkdtempSync(path.join(tmpdir(), "dl-")), "f");

  it("keeps a download that matches", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body)),
    );
    const file = destination();
    const expected = createHash("sha256").update(body).digest("hex");
    await download("https://x/f", file, expected, () => undefined);
    expect(readFileSync(file)).toEqual(body);
  });

  it("deletes a download that doesn't", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body)),
    );
    const file = destination();
    await expect(
      download("https://x/f", file, sha, () => undefined),
    ).rejects.toThrow("doesn't match");
    expect(() => readFileSync(file)).toThrow();
  });
});
