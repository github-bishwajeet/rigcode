import { existsSync, renameSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const VERSION = "1.10.1";
export const APP_ID = "rigcode";

/** Where Rig keeps its database and runtime files. Override with RIG_DATA_DIR. */
export function dataDir(): string {
  return process.env.RIG_DATA_DIR ?? join(homedir(), ".rigcode");
}

/** Run once, before anything touches the data folder. Only the default folder is ever moved. */
export function migrateDefaultDataDir(): boolean {
  if (process.env.RIG_DATA_DIR) return false;
  return migrateLegacyDataDir(dataDir(), join(homedir(), ".loomcode"));
}

/**
 * Rig used to be called Loom and kept its data in ~/.loomcode. The first time Rig starts, move that
 * folder (and its database) over, and leave a link at the old path: worktrees and Git's own
 * worktree records hold absolute paths inside it. Best effort; on failure Rig starts fresh.
 * Keep in sync with apps/desktop/src/main.ts.
 */
export function migrateLegacyDataDir(dir: string, legacy: string): boolean {
  if (existsSync(dir) || !existsSync(legacy)) return false;
  try {
    renameSync(legacy, dir);
    for (const suffix of ["", "-wal", "-shm"]) {
      const old = join(dir, `loom.db${suffix}`);
      if (existsSync(old)) renameSync(old, join(dir, `rig.db${suffix}`));
    }
    // A junction needs no admin rights or Developer Mode on Windows (a directory symlink does).
    symlinkSync(dir, legacy, process.platform === "win32" ? "junction" : undefined);
    return true;
  } catch {
    return false;
  }
}

export const DEFAULT_PORT = Number(process.env.RIG_PORT ?? 4580);

/**
 * Rig's own Google OAuth client, a "Desktop app" client the maintainer fills in here. Google's
 * docs say an installed app's client secret can't be kept confidential and isn't treated as one:
 * PKCE and the loopback redirect protect the sign-in. Each user still signs in with their own
 * Google account; the environment variables are for development copies.
 */
export const GOOGLE_OAUTH_CLIENT = {
  id: process.env.RIG_GOOGLE_CLIENT_ID ?? "",
  secret: process.env.RIG_GOOGLE_CLIENT_SECRET ?? "",
};

/**
 * Google Drive's own client, in a separate Google Cloud project. Drive reads with a restricted
 * scope that stays unverified (verifying it needs a paid yearly assessment), and Google verifies
 * a whole project's consent screen at once: on its own project, Drive's warning and 100-user cap
 * can't hold back Calendar's free verification.
 */
export const GOOGLE_DRIVE_OAUTH_CLIENT = {
  id: process.env.RIG_GOOGLE_DRIVE_CLIENT_ID ?? "",
  secret: process.env.RIG_GOOGLE_DRIVE_CLIENT_SECRET ?? "",
};
