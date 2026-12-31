/**
 * The phone app: this same UI inside the Rig Android/iOS shell (apps/mobile), which talks to a
 * paired Mac over Wi‑Fi. The shell injects `window.rigNativeShell` before the page loads and
 * answers calls through `window.__rigNative`.
 *
 * Rig on the web (app.rig.jeetstack.com, built with VITE_RIG_WEB=1) is the same UI in any browser.
 * Like the phone app it runs nothing itself: it talks to a paired computer, always through the
 * relay (a page served over https can't open plain connections to a computer on the network).
 *
 * In a browser, `?mobile` (remembered) turns phone mode on for development; native calls then fail
 * and the UI falls back to pasting a pairing code.
 */

type Shell = {
  platform: "android" | "ios";
  version: string;
  /** JSON `{ host, port, token }` the old native screens saved (app ≤ 0.6.53). */
  legacyPair?: string | null;
  /** Whether the phone is set to dark mode when the page loaded (app ≥ 0.6.91). */
  dark?: boolean | null;
};

const shell = (window as unknown as { rigNativeShell?: Shell }).rigNativeShell;

/** Rig on the web: the hosted build, in any browser. */
export const web: boolean = !shell && import.meta.env.VITE_RIG_WEB === "1";

/** Phone mode for development (`?mobile`, remembered). */
const devPhone: boolean = (() => {
  if (shell || web) return false;
  try {
    const q = new URLSearchParams(location.search);
    if (q.has("mobile")) localStorage.setItem("rig.mobile", q.get("mobile") === "0" ? "0" : "1");
    return localStorage.getItem("rig.mobile") === "1";
  } catch {
    return false;
  }
})();

/**
 * A remote client: the phone app or Rig on the web. It runs nothing itself and talks to a paired
 * computer, so there's no local server, setup guide or local models, and it keeps working from
 * what it saved while that computer is out of reach.
 */
export const mobile: boolean = !!shell || web || devPhone;

/**
 * A touch screen with an on-screen keyboard: the phone app, or Rig on the web on a phone or
 * tablet. Enter adds a line instead of sending, the composer doesn't grab focus (that would pop
 * the keyboard up), pull down refreshes, and keyboard shortcut hints are hidden.
 */
export const touch: boolean =
  !!shell ||
  devPhone ||
  (web && typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches);

/** What this client is, for wording: "browser" on the web, "phone" in the phone app. */
export const thisDevice: "browser" | "phone" = web ? "browser" : "phone";

/** The phone's dark-mode setting at load, or null when unknown. Later changes arrive as "scheme" events. */
export const nativeDark: boolean | null = typeof shell?.dark === "boolean" ? shell.dark : null;

/** Version of the installed phone app, or null in a browser. */
export const nativeVersion = shell?.version ?? null;

/** Pairing from before the phone app showed this UI, if any. */
export function legacyPair(): { host: string; port: number; token: string } | null {
  try {
    const p = shell?.legacyPair ? JSON.parse(shell.legacyPair) : null;
    return p && typeof p.host === "string" && p.host && typeof p.token === "string" && p.token
      ? { host: p.host, port: Number(p.port) || 4580, token: p.token }
      : null;
  } catch {
    return null;
  }
}

/** Signed-in account as the shell's Clerk session reports it. */
export type NativeAccount = { signedIn: boolean; userId: string | null; email: string | null };

type Calls = {
  /** Camera QR scan; resolves with the code's text, or null when cancelled. */
  scanQr: [Record<string, never>, string | null];
  account: [Record<string, never>, NativeAccount];
  signIn: [{ provider: "google" | "github" }, NativeAccount];
  signOut: [Record<string, never>, NativeAccount];
  /** Deletes the signed-in Rig account (the Clerk user) and signs out. */
  deleteAccount: [Record<string, never>, NativeAccount];
  /** A fresh Clerk JWT for the Mac (it accepts the linked account instead of a pairing code). */
  token: [Record<string, never>, string | null];
  /** Finds a Mac signed into the same account on this Wi‑Fi. */
  discover: [Record<string, never>, { host: string; port: number; name: string } | null];
  openUrl: [{ url: string }, boolean];
  setStatusBar: [{ dark: boolean }, boolean];
  exitApp: [Record<string, never>, boolean];
  /** Reads text with the phone's own voice; resolves when it finishes or is stopped. */
  speak: [{ text: string; rate: number }, boolean];
  stopSpeaking: [Record<string, never>, boolean];
  /** Voice input; "speech" events carry the words so far, the answer is the final text. */
  listen: [{ lang: string }, string];
  stopListening: [Record<string, never>, boolean];
};

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
const pending = new Map<string, Pending>();
let nextId = 0;

type Listener = (event: string, data: unknown) => void;
const listeners = new Set<Listener>();

type Bridge = {
  reply: (id: string, ok: boolean, value: unknown) => void;
  event: (name: string, data: unknown) => void;
};

(window as unknown as { __rigNative: Bridge }).__rigNative = {
  reply(id, ok, value) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (ok) p.resolve(value);
    else p.reject(new Error(String(value)));
  },
  event(name, data) {
    for (const fn of listeners) fn(name, data);
  },
};

/** Calls the phone shell. Rejects in a browser. */
export function native<K extends keyof Calls>(method: K, args: Calls[K][0]): Promise<Calls[K][1]> {
  const post = (window as unknown as { ReactNativeWebView?: { postMessage: (s: string) => void } })
    .ReactNativeWebView;
  if (!post) return Promise.reject(new Error("Only in the Rig phone app"));
  const id = `n${++nextId}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    post.postMessage(JSON.stringify({ id, method, args }));
  });
}

export const hasNative = () =>
  !!(window as unknown as { ReactNativeWebView?: unknown }).ReactNativeWebView;

/** Events from the shell: "back" (Android back button), "resume" (app back in front). */
export function onNative(fn: Listener) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
