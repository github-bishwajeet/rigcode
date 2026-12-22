import { useRig } from "../store";
import { request } from "./connection";
import { desktop } from "./desktop";
import { mobile } from "./native";
import { settings, useSettings } from "./settings";

/**
 * Opt-in crash reports from the window (packages/contracts/src/crash.ts). Unexpected errors go to
 * the computer's Rig server, which scrubs them and sends them only if the person said yes there.
 * The desktop window asks and stores the answer; the phone app only passes its errors along.
 */
export const crashAskAvailable = Boolean(desktop) && !mobile;

const MAX_PER_LOAD = 5;
const NOISE =
  /ResizeObserver loop|^Script error\.?$|AbortError|Failed to fetch|Load failed|NetworkError|Not connected|WebSocket/i;

const seen = new Set<string>();
let waiting: { message: string; stack?: string }[] = [];

function capture(error: unknown) {
  const message =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : typeof error === "string"
        ? error
        : "Unknown error";
  const stack = error instanceof Error ? error.stack : undefined;
  if (NOISE.test(message)) return;
  // Only errors thrown by Rig's own code, not browser extensions or injected scripts.
  if (stack && !/\/assets\/|\/src\/|android_asset|localhost|127\.0\.0\.1/.test(stack)) return;
  if (seen.has(message) || seen.size >= MAX_PER_LOAD) return;
  seen.add(message);
  waiting.push({ message: message.slice(0, 2000), stack: stack?.slice(0, 8000) });
  void send();
}

async function send() {
  if (useRig.getState().status !== "connected") return;
  const batch = waiting;
  waiting = [];
  for (const r of batch) {
    try {
      await request({ type: "crash.report", source: mobile ? "phone" : "window", ...r });
    } catch {
      // An older Rig server, or the connection dropped: not worth retrying.
    }
  }
}

function syncConsent() {
  const on = settings().crashReports;
  if (!crashAskAvailable || on === null || useRig.getState().status !== "connected") return;
  void request({ type: "crashReports.set", on }).catch(() => {});
}

export function startCrashReports() {
  window.addEventListener("error", (e) => capture(e.error ?? e.message));
  window.addEventListener("unhandledrejection", (e) => capture(e.reason));
  useRig.subscribe((s, prev) => {
    if (s.status === "connected" && prev.status !== "connected") {
      syncConsent();
      void send();
    }
  });
  useSettings.subscribe((s, prev) => {
    if (s.crashReports !== prev.crashReports) syncConsent();
  });
}
