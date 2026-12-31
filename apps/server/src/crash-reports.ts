import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CRASH_ENDPOINT,
  type CrashReport,
  type CrashSource,
  crashMessage,
  crashPlatform,
  scrubCrashText,
  scrubStack,
} from "@rigcode/contracts";
import { dataDir, VERSION } from "./config.js";
import { maskText } from "./guard.js";

/**
 * Opt-in crash reports (packages/contracts/src/crash.ts). Reports wait in <data>/crashes/ as
 * small JSON files, so a crash that takes the server down is still sent after the restart. They
 * go out only once the person said yes (crash-reports.json), and are deleted if they said no.
 */
const MAX_PENDING = 20;
const FLUSH_EVERY_MS = 10 * 60_000;

type Consent = { on: boolean | null; id: string };

const dir = () => join(dataDir(), "crashes");
const consentFile = () => join(dataDir(), "crash-reports.json");

export function crashConsent(): Consent {
  try {
    const c = JSON.parse(readFileSync(consentFile(), "utf8")) as Partial<Consent>;
    if (typeof c.id === "string") return { on: typeof c.on === "boolean" ? c.on : null, id: c.id };
  } catch {}
  return { on: null, id: randomUUID() };
}

export function setCrashConsent(on: boolean) {
  const c = crashConsent();
  mkdirSync(dataDir(), { recursive: true });
  writeFileSync(consentFile(), JSON.stringify({ ...c, on }));
  void flushCrashReports();
}

/** Writes a scrubbed report to disk. Synchronous, so it's safe right before the process exits. */
export function recordCrash(
  source: CrashSource,
  error: unknown,
  extra?: { stack?: string; version?: string },
) {
  try {
    if (crashConsent().on === false) return;
    const home = homedir();
    const report: CrashReport = {
      source,
      // Masked too: a saved secret shorter than what scrubbing catches never leaves this computer.
      message: maskText(crashMessage(error, home)),
      stack: maskText(
        scrubStack(extra?.stack ?? (error instanceof Error ? error.stack : undefined), home),
      ),
      version: scrubCrashText(extra?.version ?? VERSION).slice(0, 40),
      platform: crashPlatform(process.platform),
      at: Date.now(),
    };
    mkdirSync(dir(), { recursive: true });
    const files = pending();
    // Keep the newest few; a crash loop shouldn't fill the disk.
    for (const f of files.slice(0, Math.max(0, files.length - MAX_PENDING + 1)))
      rmSync(join(dir(), f), { force: true });
    writeFileSync(
      join(dir(), `${report.at}-${randomUUID().slice(0, 8)}.json`),
      JSON.stringify(report),
    );
  } catch {}
}

function pending(): string[] {
  try {
    return readdirSync(dir())
      .filter((f) => f.endsWith(".json"))
      .sort((a, b) => statSync(join(dir(), a)).mtimeMs - statSync(join(dir(), b)).mtimeMs);
  } catch {
    return [];
  }
}

let flushing = false;

/** Sends waiting reports if allowed, deletes them if not, leaves them while unanswered. */
export async function flushCrashReports(fetchImpl: typeof fetch = fetch): Promise<number> {
  if (flushing || !existsSync(dir())) return 0;
  flushing = true;
  let sent = 0;
  try {
    const consent = crashConsent();
    for (const f of pending()) {
      const path = join(dir(), f);
      if (consent.on === false) {
        rmSync(path, { force: true });
        continue;
      }
      if (consent.on !== true) continue;
      let report: CrashReport;
      try {
        report = JSON.parse(readFileSync(path, "utf8")) as CrashReport;
      } catch {
        rmSync(path, { force: true });
        continue;
      }
      try {
        const r = await fetchImpl(CRASH_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...report, id: consent.id }),
          signal: AbortSignal.timeout(10_000),
        });
        // Sent, or refused for good (bad shape, over the daily cap): either way it's done.
        if (r.ok || (r.status >= 400 && r.status < 500)) {
          rmSync(path, { force: true });
          if (r.ok) sent++;
        }
      } catch {
        break; // offline; try again later
      }
    }
  } finally {
    flushing = false;
  }
  return sent;
}

/** Same exits as Node's defaults, but the error is saved for a crash report first. */
export function installCrashHandlers() {
  const die = (error: unknown) => {
    recordCrash("server", error);
    console.error(error);
    process.exit(1);
  };
  process.on("uncaughtException", die);
  process.on("unhandledRejection", die);
  const t = setTimeout(() => void flushCrashReports(), 15_000);
  t.unref?.();
  setInterval(() => void flushCrashReports(), FLUSH_EVERY_MS).unref?.();
}
