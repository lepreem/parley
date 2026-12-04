import {
  createHash,
  createPublicKey,
  verify,
  type KeyObject,
} from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";

const REPO = "https://github.com/lepreem/parley";
const LATEST_RELEASE =
  "https://api.github.com/repos/lepreem/parley/releases/latest";

/**
 * Checks every update before it runs. Its private half never touches GitHub:
 * `scripts/signRelease.mts` signs each release from outside it, so someone who
 * takes over the repo or its workflow still can't ship anything to anyone.
 */
const RELEASE_KEY = createPublicKey(`-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAVyeL/yOrVjycwBIGfagzxowihPGdjei0oAPlT7qncWI=
-----END PUBLIC KEY-----`);

/** What `signRelease.mts` signs: the version, and each file's sha256. */
export const MANIFEST = "parley-release.json";
export const SIGNATURE = `${MANIFEST}.sig`;

export type Manifest = { version: string; files: Record<string, string> };

/** Whether version `a` is newer than `b`, comparing dotted numbers. */
export function isNewer(a: string, b: string): boolean {
  const parse = (version: string) =>
    version.replace(/^v/, "").split(".").map(Number);
  const [left, right] = [parse(a), parse(b)];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const [x, y] = [left[i] ?? 0, right[i] ?? 0];
    if (x !== y) return x > y;
  }
  return false;
}

/**
 * The newest release, if it's newer than `current`. Failing means offline or
 * rate-limited, and says nothing worth interrupting anyone for. Nothing here is
 * trusted yet: `signedRelease` checks it before anything is downloaded.
 */
export async function newerRelease(
  current: string,
): Promise<{ version: string; url: string } | undefined> {
  try {
    const response = await fetch(LATEST_RELEASE, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return undefined;
    const { tag_name: version, html_url: url } = (await response.json()) as {
      tag_name: string;
      html_url: string;
    };
    return isNewer(version, current) ? { version, url } : undefined;
  } catch {
    return undefined;
  }
}

/** The manifest, if `signature` is the release key's over exactly `bytes`. */
export function verifyManifest(
  bytes: Buffer,
  signature: string,
  key: KeyObject = RELEASE_KEY,
): Manifest {
  const signed = verify(
    null,
    bytes,
    key,
    Buffer.from(signature.trim(), "base64"),
  );
  if (!signed) throw new Error("The update isn't signed by Parley.");
  const manifest = JSON.parse(bytes.toString("utf8")) as Partial<Manifest>;
  const files = Object.entries(manifest.files ?? {});
  if (
    typeof manifest.version !== "string" ||
    !/^\d+(\.\d+)*$/.test(manifest.version) ||
    files.length === 0 ||
    !files.every(([, sha]) => /^[0-9a-f]{64}$/.test(sha))
  ) {
    throw new Error("The update's manifest is malformed.");
  }
  return manifest as Manifest;
}

/**
 * The signed manifest for release `tag`. It names its own version, so an old
 * release (signed, but with a hole since fixed) can't be passed off under a
 * newer tag, and it must be newer than what's running.
 */
export async function signedRelease(
  tag: string,
  current: string,
): Promise<Manifest> {
  const get = async (name: string) => {
    const response = await fetch(releaseFile(tag, name), {
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const [bytes, signature] = await Promise.all([get(MANIFEST), get(SIGNATURE)]);
  const manifest = verifyManifest(bytes, signature.toString("utf8"));
  if (manifest.version !== tag.replace(/^v/, "")) {
    throw new Error("The update's version doesn't match its release.");
  }
  if (!isNewer(manifest.version, current)) {
    throw new Error("The update isn't newer than this version.");
  }
  return manifest;
}

export function releaseFile(tag: string, name: string): string {
  return `${REPO}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

/**
 * The build that replaces this one, named as electron-builder.yml names it.
 * An AppImage is replaced with an AppImage, a .deb install with a .deb.
 */
export function assetFor(
  platform: NodeJS.Platform,
  arch: string,
  appImage: boolean,
): string | undefined {
  // Intel Macs have no build for now; see desktop.yml.
  if (platform === "darwin" && arch === "arm64") return "Parley-mac-arm64.dmg";
  if (platform === "win32" && arch === "x64") return "Parley-windows-x64.exe";
  if (platform === "linux") {
    const names: Record<string, [string, string]> = {
      x64: ["x86_64", "amd64"],
      arm64: ["arm64", "arm64"],
    };
    const name = names[arch];
    if (!name) return undefined;
    return appImage
      ? `Parley-linux-${name[0]}.AppImage`
      : `Parley-linux-${name[1]}.deb`;
  }
  return undefined;
}

/**
 * Downloads `url` to `destination`, hashing as it goes, and deletes it again
 * unless its sha256 is `expected`.
 */
export async function download(
  url: string,
  destination: string,
  expected: string,
  onProgress: (fraction: number) => void,
): Promise<void> {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Download failed: HTTP ${response.status}`);
  }
  const total = Number(response.headers.get("content-length")) || 0;
  const hash = createHash("sha256");
  const file = createWriteStream(destination, { mode: 0o600 });
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      hash.update(chunk);
      received += chunk.length;
      if (!file.write(chunk)) {
        await new Promise((resolve) => file.once("drain", resolve));
      }
      if (total) onProgress(received / total);
    }
    await new Promise<void>((resolve, reject) =>
      file.end((error?: Error | null) => (error ? reject(error) : resolve())),
    );
    if (hash.digest("hex") !== expected) {
      throw new Error("The download doesn't match the signed release.");
    }
  } catch (error) {
    file.destroy();
    await rm(destination, { force: true });
    throw error;
  }
}
