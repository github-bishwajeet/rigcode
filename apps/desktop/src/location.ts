/**
 * Where this computer is, for the News page's Events tab. Chromium's navigator.geolocation in
 * Electron asks Google's location service, which needs an API key Rig doesn't have, so it never
 * answers. A small native helper asks the system instead: native/location-mac.swift (Location
 * Services) and native/location-win.ps1 (Windows location).
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";

export type LocationAnswer =
  | { lat: number; lon: number; accuracy: number }
  | { error: "denied" | "off" | "unavailable" | "timeout" | "unsupported"; message: string };

function helper(): { cmd: string; args: string[] } | null {
  const base = app.getAppPath();
  if (process.platform === "win32") {
    const script = join(base, "native", "location-win.ps1");
    return {
      cmd: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
    };
  }
  if (process.platform !== "darwin") return null;
  let bin = join(base, "native", "location-mac");
  if (!app.isPackaged) {
    // Running from source: build the helper on first use (needs Xcode's command line tools).
    const src = join(base, "native", "location-mac.swift");
    bin = join(base, ".cache", "location-mac");
    if (!existsSync(bin) || statSync(bin).mtimeMs < statSync(src).mtimeMs) {
      mkdirSync(join(base, ".cache"), { recursive: true });
      execFileSync("swiftc", ["-O", src, "-o", bin]);
    }
  }
  return { cmd: bin, args: [] };
}

let running: Promise<LocationAnswer> | null = null;

/** One answer at a time: a second ask while macOS's question is up waits for the same one. */
export function locate(): Promise<LocationAnswer> {
  if (running) return running;
  running = new Promise<LocationAnswer>((resolve) => {
    let h: ReturnType<typeof helper>;
    try {
      h = helper();
    } catch (e) {
      resolve({ error: "unavailable", message: (e as Error).message });
      return;
    }
    if (!h) {
      resolve({
        error: "unsupported",
        message: "This computer can't share its location with Rig.",
      });
      return;
    }
    execFile(
      h.cmd,
      h.args,
      { timeout: 75_000, windowsHide: true, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        const line = String(stdout).trim().split("\n").pop() ?? "";
        try {
          const r = JSON.parse(line) as LocationAnswer;
          if ("lat" in r && Number.isFinite(r.lat) && Number.isFinite(r.lon)) return resolve(r);
          if ("error" in r) return resolve(r);
        } catch {}
        resolve({
          error: "unavailable",
          message: err ? "Couldn't ask the system for your location." : "No location came back.",
        });
      },
    );
  }).finally(() => {
    running = null;
  });
  return running;
}
