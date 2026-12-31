/**
 * Phone app: wakes a stopped cloud computer (a GitHub Codespace). The phone holds no GitHub token
 * for this: it opens the codespace on GitHub, where the person is signed in, and opening it
 * starts it. Rig starts by itself in there whenever the codespace starts, and the relay doorbell
 * connects the phone as soon as it's up. Browsers only open a page on a tap, so this is a button.
 */
import { create } from "zustand";
import { type Computer, useComputers } from "./computers";
import { hasNative, native } from "./native";

/** How long after a tap the phone says it's waking (a cold start takes about a minute). */
const WAKING_MS = 3 * 60_000;

export const useCloudWake = create<{ waking: string | null; at: number }>(() => ({
  waking: null,
  at: 0,
}));

/** The codespace's page on GitHub; opening it starts the codespace. */
export const codespaceUrl = (codespace: string) =>
  `https://${encodeURIComponent(codespace)}.github.dev`;

/** Whether `c` was asked to wake a moment ago. */
export const wakingNow = (c: Computer) => {
  const s = useCloudWake.getState();
  return s.waking === c.id && Date.now() - s.at < WAKING_MS;
};

/** Opens the codespace on GitHub, which starts it. Call from a tap. */
export function wakeCloud(c: Computer) {
  if (!c.cloud) return;
  const url = codespaceUrl(c.cloud.codespace);
  useCloudWake.setState({ waking: c.id, at: Date.now() });
  useComputers.setState({ problem: `Waking ${c.name}. This takes about a minute.` });
  if (hasNative()) void native("openUrl", { url }).catch(() => {});
  else window.open(url, "_blank", "noopener");
}

export function wakeDone() {
  if (useCloudWake.getState().waking) useCloudWake.setState({ waking: null });
}
