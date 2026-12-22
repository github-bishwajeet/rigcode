import type { ApprovalMode, ProviderId } from "@rigcode/contracts";
import { create } from "zustand";
import { native } from "./native";

export type Theme = "dark" | "light" | "system";
export type UserMessageSide = "left" | "right";

export type Settings = {
  /** Agent for new threads; null = the last one used. */
  defaultProvider: ProviderId | null;
  /** Approval mode new threads start in. */
  defaultMode: ApprovalMode;
  /** New threads start with the token saver on. */
  saveTokens: boolean;
  theme: Theme;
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
const DEFAULTS: Settings = {
  defaultProvider: null,
  defaultMode: "auto",
  saveTokens: false,
  theme: "dark",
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
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Settings>) };
  } catch {
    return DEFAULTS;
  }
}

export const useSettings = create<Settings>(() => load());

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
  useSettings.setState({ [key]: value } as Pick<Settings, K>);
  localStorage.setItem(KEY, JSON.stringify(useSettings.getState()));
}

export const settings = () => useSettings.getState();

// ---------- Theme ----------

const dark = window.matchMedia("(prefers-color-scheme: dark)");

function applyTheme() {
  const { theme } = settings();
  const isDark = theme === "dark" || (theme === "system" && dark.matches);
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.style.colorScheme = isDark ? "dark" : "light";
  // Phone app: status bar icons follow the theme.
  void native("setStatusBar", { dark: isDark }).catch(() => {});
}

applyTheme();
dark.addEventListener("change", applyTheme);
useSettings.subscribe((s, prev) => {
  if (s.theme !== prev.theme) applyTheme();
});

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
