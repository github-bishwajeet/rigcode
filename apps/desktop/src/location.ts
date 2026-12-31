/**
 * Where this computer is, for the News page's Events tab. Chromium's navigator.geolocation in
 * Electron asks Google's location service, which needs an API key Rig doesn't have, so it never
 * answers. A small native helper asks the system instead: native/location-mac.swift (Location
 * Services) and native/location-win.ps1 (Windows location).
 */
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { app } from "electron";

export type LocationAnswer =
  | { lat: number; lon: number; accuracy: number }
  | { error: "denied" | "off" | "unavailable" | "timeout" | "unsupported"; message: string };

/** "Rig Location.app" from the package, or built next to the source when running from it. */
function macHelperApp(): string {
  const base = app.getAppPath();
  if (app.isPackaged) return join(base, "native", "Rig Location.app");
  // Running from source: build the bundle on first use (needs Xcode's command line tools).
  const src = join(base, "native", "location-mac.swift");
  const bundle = join(base, ".cache", "Rig Location.app");
  const bin = join(bundle, "Contents", "MacOS", "location-mac");
  if (!existsSync(bin) || statSync(bin).mtimeMs < statSync(src).mtimeMs) {
    mkdirSync(dirname(bin), { recursive: true });
    copyFileSync(
      join(base, "native", "location-mac.plist"),
      join(bundle, "Contents", "Info.plist"),
    );
    execFileSync("swiftc", ["-O", src, "-o", bin]);
    execFileSync("codesign", ["--force", "--sign", "-", bundle]);
  }
  return bundle;
}

function helper(out: string): { cmd: string; args: string[] } | null {
  if (process.platform === "win32") {
    const script = join(app.getAppPath(), "native", "location-win.ps1");
    return {
      cmd: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
    };
  }
  if (process.platform !== "darwin") return null;
  // Opened as an app (not run as Rig's child), so macOS asks about it and remembers the answer.
  // -n: a fresh copy each time; -W: wait for it to finish.
  return { cmd: "open", args: ["-n", "-W", "-a", macHelperApp(), "--args", "--out", out] };
}

let running: Promise<LocationAnswer> | null = null;

/** One answer at a time: a second ask while macOS's question is up waits for the same one. */
export function locate(): Promise<LocationAnswer> {
  if (running) return running;
  running = new Promise<LocationAnswer>((resolve) => {
    const out = join(app.getPath("temp"), `rig-location-${process.pid}-${Date.now()}.json`);
    let h: ReturnType<typeof helper>;
    try {
      h = helper(out);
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
        let text = String(stdout);
        if (existsSync(out)) {
          text = readFileSync(out, "utf8");
          rmSync(out, { force: true });
        }
        const line = text.trim().split("\n").pop() ?? "";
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
