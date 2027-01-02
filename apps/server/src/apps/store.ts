import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppId } from "@rigcode/contracts";
import { dataDir } from "../config.js";
import type { Creds } from "./types.js";

/**
 * ~/.rigcode/apps.json (mode 600): which apps are in the rail, and the sign-ins of the apps Rig
 * connects itself. Agents can't read it (the guard keeps them out of Rig's data folder).
 */
export type AppsFile = {
  added: AppId[];
  creds: Partial<Record<AppId, Creds>>;
  accounts: Partial<Record<AppId, string>>;
};

const file = () => join(dataDir(), "apps.json");

export function appsFileExists(): boolean {
  return existsSync(file());
}

export function readApps(): AppsFile {
  try {
    const o = JSON.parse(readFileSync(file(), "utf8")) as Partial<AppsFile>;
    return {
      added: Array.isArray(o.added) ? o.added : [],
      creds: o.creds && typeof o.creds === "object" ? o.creds : {},
      accounts: o.accounts && typeof o.accounts === "object" ? o.accounts : {},
    };
  } catch {
    return { added: [], creds: {}, accounts: {} };
  }
}

export function writeApps(data: AppsFile): void {
  mkdirSync(dataDir(), { recursive: true });
  writeFileSync(file(), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

export function updateApps(change: (data: AppsFile) => void): AppsFile {
  const data = readApps();
  change(data);
  writeApps(data);
  return data;
}
