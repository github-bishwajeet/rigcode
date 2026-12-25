/**
 * Voice input for the composer, with each platform's own free speech recognition. Rig records and
 * sends nothing itself:
 *
 * - Phone app: the phone's recognizer, through the shell (`listen`). Words appear as you speak.
 * - Mac and Windows apps: macOS Dictation or Windows voice typing (Win+H), which type straight
 *   into the focused message box. Electron's own Web Speech doesn't work (it has no Google key).
 * - Browsers: Web Speech, in Chrome, Edge and Safari.
 */
import { desktop } from "./desktop";
import { hasNative, native, onNative } from "./native";

export type VoiceKind = "phone" | "system" | "browser";

type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult:
    | ((e: {
        results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
      }) => void)
    | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};

function browserRecognition(): (new () => Recognition) | null {
  const w = window as unknown as {
    SpeechRecognition?: new () => Recognition;
    webkitSpeechRecognition?: new () => Recognition;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** How voice input works here, or null where it can't (a browser without Web Speech). */
export function voiceKind(): VoiceKind | null {
  if (hasNative()) return "phone";
  if (desktop)
    return desktop.dictate && /^(darwin|win32)$/.test(desktop.platform) ? "system" : null;
  return browserRecognition() ? "browser" : null;
}

export type VoiceSession = {
  /** Words heard so far (phone and browser), replaced as recognition firms up. */
  onText: (text: string) => void;
  /** Listening stopped: the final text was already given to onText. */
  onEnd: () => void;
  onError: (message: string) => void;
};

const lang = () => (typeof navigator !== "undefined" && navigator.language) || "en-US";

/**
 * Starts listening. Returns a stop function. With "system" the OS shows its own listening UI and
 * types into the focused field, so onEnd fires right away.
 */
export function startVoice(session: VoiceSession): () => void {
  const kind = voiceKind();
  if (kind === "phone") {
    let live = true;
    const off = onNative((name, data) => {
      const d = data as { text?: unknown } | null;
      if (live && name === "speech" && typeof d?.text === "string") session.onText(d.text);
    });
    native("listen", { lang: lang() })
      .then(
        (text) => {
          if (live && text) session.onText(text);
        },
        (err: Error) => {
          // A phone app from before voice input answers "Unknown call listen".
          if (live)
            session.onError(
              /Unknown call/.test(err.message)
                ? "Update the Rig app on your phone to use voice input."
                : err.message,
            );
        },
      )
      .finally(() => {
        off();
        if (live) session.onEnd();
        live = false;
      });
    return () => {
      void native("stopListening", {}).catch(() => {});
    };
  }
  if (kind === "system") {
    void desktop?.dictate?.().then((ok) => {
      if (!ok) session.onError("Dictation isn't available on this computer.");
    });
    session.onEnd();
    return () => {};
  }
  const Ctor = browserRecognition();
  if (!Ctor) {
    session.onError("Voice input isn't available in this browser.");
    session.onEnd();
    return () => {};
  }
  const rec = new Ctor();
  rec.lang = lang();
  rec.interimResults = true;
  rec.continuous = false;
  rec.onresult = (e) => {
    let text = "";
    for (let i = 0; i < e.results.length; i++) text += e.results[i]?.[0]?.transcript ?? "";
    session.onText(text);
  };
  rec.onerror = (e) => {
    if (e.error === "no-speech" || e.error === "aborted") return;
    session.onError(
      e.error === "not-allowed"
        ? "Allow the microphone for this site to use voice input."
        : "Voice input stopped. Try again.",
    );
  };
  rec.onend = () => session.onEnd();
  rec.start();
  return () => rec.stop();
}
