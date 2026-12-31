/**
 * The key this computer's own window presents on every request (`/ws`, `/__rig/*`), even over
 * loopback: anything else on this computer (another user, a script an npm install ran, an agent
 * told to by a web page it read) can reach 127.0.0.1 too, so being local proves nothing.
 *
 * Random per launch, kept in memory. It reaches the window out of band:
 * - the desktop app gets it from this process over IPC (the "ready" message) and hands it to its
 *   own windows through the preload bridge;
 * - `bun dev` / `bun start` (no desktop app): written to `<data dir>/local-key`, readable only by
 *   this user, where Vite's dev server picks it up; `bun start` also prints a link carrying it.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./config.js";

export const LOCAL_KEY = randomBytes(32).toString("base64url");

export const localKeyPath = () => join(dataDir(), "local-key");

/** For tools on this computer that aren't the desktop app (see above). Only this user can read it. */
export function writeLocalKeyFile() {
  const file = localKeyPath();
  writeFileSync(file, LOCAL_KEY, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
}

/** On exit, unless another Rig server has written its own key there since. */
export function removeLocalKeyFile() {
  try {
    if (readFileSync(localKeyPath(), "utf8") === LOCAL_KEY) rmSync(localKeyPath(), { force: true });
  } catch {}
}
