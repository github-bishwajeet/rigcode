import type { ApprovalMode, ProviderId } from "@rigcode/contracts";
import { create } from "zustand";
import { desktop } from "./desktop";
import { installLens } from "./glass-lens";
import { mobile, native, nativeDark, onNative } from "./native";

export type Theme = "dark" | "light" | "system";
export type UserMessageSide = "left" | "right";
/** The overall style (index.css: .look-airy, .look-glass). "current" is the standard look. */
export type Look = "current" | "airy" | "glass";

export type Settings = {
  /** Agent for new threads; null = the last one used. */
  defaultProvider: ProviderId | null;
  /** Approval mode new threads start in. */
  defaultMode: ApprovalMode;
  /** New threads start with the token saver on. */
  saveTokens: boolean;
  theme: Theme;
  look: Look;
  /** Tighter spacing and smaller type, so more fits on screen (any style). */
  compact: boolean;
  /** Stronger text, borders and focus rings (any style). */
  highContrast: boolean;
  /** Hides the sidebar and the side rail so only the thread is left (⌘⇧F). */
  focus: boolean;
  /** Where your messages sit in the thread. */
  userMessageSide: UserMessageSide;
  /**
   * System voice for Read aloud (`SpeechSynthesisVoice.voiceURI`).
   * null = pick the most natural-sounding English voice available.
   */
  readAloudVoice: string | null;
  /** Read-aloud speed (0.8–1.2). */
  readAloudRate: number;
  /** System notification when a turn ends or needs approval while Rig isn't in front. */
  notify: boolean;
  /** A short sound with those notifications. */
  sound: boolean;
  /** Daily anonymous "Rig was opened" count (lib/usage.ts). null = not asked yet. */
  usagePing: boolean | null;
  /** Opt-in crash reports (lib/crash.ts). null = not asked yet. */
  crashReports: boolean | null;
};

const KEY = "rig.settings";
/** Set once the theme was picked in Settings (the phone app used to save "dark" without asking). */
const THEME_CHOSEN = "rig.themeChosen";
const DEFAULTS: Settings = {
  defaultProvider: null,
  defaultMode: "auto",
  saveTokens: false,
  // The phone app follows the phone's light/dark setting; the desktop starts dark.
  theme: mobile ? "system" : "dark",
  look: "current",
  compact: false,
  highContrast: false,
  focus: false,
  userMessageSide: "right",
  readAloudVoice: null,
  readAloudRate: 0.96,
  notify: true,
  sound: false,
  usagePing: null,
  crashReports: null,
};

function load(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Settings>;
    if (mobile && saved.theme === "dark" && !localStorage.getItem(THEME_CHOSEN)) delete saved.theme;
    return { ...DEFAULTS, ...saved };
  } catch {
    return DEFAULTS;
  }
}

export const useSettings = create<Settings>(() => load());

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
  useSettings.setState({ [key]: value } as Pick<Settings, K>);
  localStorage.setItem(KEY, JSON.stringify(useSettings.getState()));
  if (key === "theme") localStorage.setItem(THEME_CHOSEN, "1");
}

export const settings = () => useSettings.getState();

// ---------- Theme ----------

const dark = window.matchMedia("(prefers-color-scheme: dark)");
// In the phone app the shell says what the phone is set to; the web view's media query can lag.
let phoneDark = nativeDark;

function applyTheme() {
  const { theme } = settings();
  const isDark = theme === "dark" || (theme === "system" && (phoneDark ?? dark.matches));
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.style.colorScheme = isDark ? "dark" : "light";
  // Phone app: status bar icons follow the theme.
  void native("setStatusBar", { dark: isDark }).catch(() => {});
}

applyTheme();
dark.addEventListener("change", applyTheme);
onNative((event, data) => {
  if (event !== "scheme" || typeof (data as { dark?: unknown })?.dark !== "boolean") return;
  phoneDark = (data as { dark: boolean }).dark;
  applyTheme();
});
useSettings.subscribe((s, prev) => {
  if (s.theme !== prev.theme) applyTheme();
  if (s.look !== prev.look) applyLook();
  if (s.compact !== prev.compact || s.highContrast !== prev.highContrast || s.focus !== prev.focus)
    applyModes();
});

const reduceTransparency = window.matchMedia?.("(prefers-reduced-transparency: reduce)");

function applyLook() {
  const look = settings().look;
  const root = document.documentElement;
  root.classList.toggle("look-airy", look === "airy");
  root.classList.toggle("look-glass", look === "glass");
  if (look === "glass") installLens();
  // Desktop: real system glass behind the window, unless the user asked for less transparency.
  const native = look === "glass" && !reduceTransparency?.matches;
  const ask = desktop?.glass;
  if (!ask) {
    root.classList.remove("glass-native");
    return;
  }
  void ask(native)
    .then((on) => root.classList.toggle("glass-native", on && settings().look === "glass"))
    .catch(() => root.classList.remove("glass-native"));
}
applyLook();

/** Compact, High contrast and Focus combine with any style; each is a class on <html>. */
function applyModes() {
  const { compact, highContrast, focus } = settings();
  const root = document.documentElement;
  root.classList.toggle("density-compact", compact);
  root.classList.toggle("contrast-high", highContrast);
  root.classList.toggle("focus-mode", focus);
}
applyModes();
reduceTransparency?.addEventListener?.("change", applyLook);

// ---------- Notifications ----------

/** Asks for permission the first time it's needed. Returns whether notifications can show. */
export async function notificationsAllowed() {
  if (!("Notification" in window)) return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  return (await Notification.requestPermission()) === "granted";
}

let audio: AudioContext | null = null;
function chime() {
  try {
    audio ??= new AudioContext();
    const now = audio.currentTime;
    for (const [i, freq] of [660, 880].entries()) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.08, now + i * 0.12 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.12 + 0.25);
      osc.connect(gain).connect(audio.destination);
      osc.start(now + i * 0.12);
      osc.stop(now + i * 0.12 + 0.3);
    }
  } catch {}
}

/** Shows a notification unless Rig is the window in front, or the user turned them off. */
export async function notify(title: string, body: string, onClick?: () => void) {
  const s = settings();
  if (!s.notify || (document.visibilityState === "visible" && document.hasFocus())) return;
  if (!(await notificationsAllowed())) return;
  const n = new Notification(title, { body, silent: true });
  n.onclick = () => {
    window.focus();
    onClick?.();
    n.close();
  };
  if (s.sound) chime();
}
