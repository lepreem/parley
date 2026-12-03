/**
 * Signs a release so the app will install it, then publishes it. The workflow
 * leaves each release a draft; this runs outside GitHub, where the private key
 * is, so taking over the repo or its workflow isn't enough to ship an update.
 *
 *   npm run sign-release -- v0.2.0
 *
 * It downloads every build, hashes them itself, checks those against the
 * workflow's SHA256SUMS, signs the version and hashes, uploads the manifest and
 * signature, and publishes. The key is PARLEY_RELEASE_KEY, or
 * ~/.config/parley/release-key.pem.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";

// src/ is CommonJS, whose exports an .mts file can't name in an import.
const { MANIFEST, SIGNATURE, verifyManifest } = createRequire(import.meta.url)(
  "../src/updates.ts",
) as typeof import("../src/updates");

const tag = process.argv[2];
if (!tag?.startsWith("v")) throw new Error("Usage: sign-release v0.2.0");
const keyPath =
  process.env.PARLEY_RELEASE_KEY ??
  path.join(homedir(), ".config", "parley", "release-key.pem");
const gh = (...args: string[]) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });

// Published releases are immutable, so a manifest can only be added to a draft.
const { isDraft } = JSON.parse(
  gh("release", "view", tag, "--json", "isDraft"),
) as {
  isDraft: boolean;
};
if (!isDraft) throw new Error(`${tag} is already published.`);

const dir = mkdtempSync(path.join(tmpdir(), "parley-sign-"));
gh("release", "download", tag, "--dir", dir, "--pattern", "Parley-*");
gh("release", "download", tag, "--dir", dir, "--pattern", "SHA256SUMS");

const files: Record<string, string> = {};
for (const name of readdirSync(dir)
  .filter((n) => n.startsWith("Parley-"))
  .sort()) {
  files[name] = createHash("sha256")
    .update(readFileSync(path.join(dir, name)))
    .digest("hex");
}
const fromWorkflow = Object.fromEntries(
  readFileSync(path.join(dir, "SHA256SUMS"), "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split(/\s+\*?/).reverse()),
) as Record<string, string>;
for (const [name, sha] of Object.entries(files)) {
  if (fromWorkflow[name] !== sha)
    throw new Error(`${name} doesn't match SHA256SUMS.`);
}
if (Object.keys(files).length !== Object.keys(fromWorkflow).length) {
  throw new Error("SHA256SUMS lists a file the release doesn't have.");
}

const manifest = Buffer.from(
  `${JSON.stringify({ version: tag.slice(1), files }, null, 2)}\n`,
);
const signature = sign(null, manifest, createPrivateKey(readFileSync(keyPath)));
// Fails if this key isn't the one the app carries.
verifyManifest(manifest, signature.toString("base64"));

writeFileSync(path.join(dir, MANIFEST), manifest);
writeFileSync(path.join(dir, SIGNATURE), `${signature.toString("base64")}\n`);
gh(
  "release",
  "upload",
  tag,
  path.join(dir, MANIFEST),
  path.join(dir, SIGNATURE),
  "--clobber",
);
gh("release", "edit", tag, "--draft=false", "--latest");
console.log(`Signed and published ${tag}:`, Object.keys(files).join(", "));
