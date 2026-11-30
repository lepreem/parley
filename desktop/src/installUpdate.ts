import { execFile, spawn } from "node:child_process";
import { chmod, mkdtemp, rename } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { app } from "electron";

const run = promisify(execFile);

/**
 * Where to download the new build. An AppImage goes next to the running one,
 * so it can be renamed over it; anything else goes in a fresh temp folder.
 */
export async function downloadPath(asset: string): Promise<string> {
  const appImage = process.env.APPIMAGE;
  if (appImage && asset.endsWith(".AppImage")) return `${appImage}.update`;
  const folder = await mkdtemp(
    path.join(app.getPath("temp"), "parley-update-"),
  );
  return path.join(folder, asset);
}

/**
 * Puts the build at `file`, already checked against the signed release, in
 * this one's place and quits into it. Throws where it can't, and the person
 * downloads it themselves instead.
 */
export async function installUpdate(file: string): Promise<void> {
  if (file.endsWith(".exe")) return installWindows(file);
  if (file.endsWith(".AppImage")) return installAppImage(file);
  if (file.endsWith(".deb")) return installDeb(file);
  if (file.endsWith(".dmg")) return installMac(file);
  throw new Error(`Parley can't install ${path.basename(file)} itself.`);
}

/** The one-click installer closes this copy, installs and starts the new one. */
function installWindows(file: string) {
  spawn(file, ["--updated", "--force-run"], {
    detached: true,
    stdio: "ignore",
  }).unref();
  app.quit();
}

/** Linux lets a running program's file be renamed over. */
async function installAppImage(file: string) {
  const appImage = process.env.APPIMAGE;
  if (!appImage) throw new Error("This copy of Parley isn't an AppImage.");
  await chmod(file, 0o755);
  await rename(file, appImage);
  app.relaunch({ execPath: appImage });
  app.quit();
}

/** Installing a package takes the system's password prompt. */
async function installDeb(file: string) {
  await run("pkexec", ["dpkg", "-i", file]);
  app.relaunch();
  app.quit();
}

/**
 * Copies the new app out of the disk image next to this one, then once this
 * one has quit swaps them and opens it. If the swap fails, the old app goes
 * back, so a failed update never leaves no Parley at all.
 */
async function installMac(file: string) {
  // .../Parley.app/Contents/MacOS/Parley
  const bundle = path.resolve(process.execPath, "../../..");
  if (!bundle.endsWith(".app") || bundle.includes("/AppTranslocation/")) {
    throw new Error("Move Parley to your Applications folder first.");
  }
  const incoming = path.join(path.dirname(bundle), ".Parley-update.app");
  const mount = await mkdtemp(path.join(app.getPath("temp"), "parley-dmg-"));
  await run("hdiutil", [
    "attach",
    "-nobrowse",
    "-readonly",
    "-noautoopen",
    "-mountpoint",
    mount,
    file,
  ]);
  try {
    await run("rm", ["-rf", incoming]);
    await run("ditto", [path.join(mount, "Parley.app"), incoming]);
  } finally {
    await run("hdiutil", ["detach", mount, "-quiet"]).catch(() => undefined);
  }
  const swap = `
    while kill -0 "$1" 2>/dev/null; do sleep 0.2; done
    old="$2"; new="$3"; backup="$2.old"
    rm -rf "$backup"
    if mv "$old" "$backup"; then
      mv "$new" "$old" || mv "$backup" "$old"
    fi
    rm -rf "$backup" "$new"
    open "$old"`;
  spawn("/bin/sh", ["-c", swap, "sh", String(process.pid), bundle, incoming], {
    detached: true,
    stdio: "ignore",
  }).unref();
  app.quit();
}
