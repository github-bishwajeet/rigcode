import { hasNative, native } from "./native";

/**
 * Picks a more natural-sounding system voice for read-aloud.
 * Browser defaults are often compact/robotic; local Enhanced/Premium voices sound closer to human.
 */

const NATURAL = /\b(natural|neural|premium|enhanced|siri|super|quality|wavenet|neural2|studio)\b/i;
const ENGLISH = /^en([-_]|$)/i;
/** Common macOS / Windows voices that tend to sound less synthetic. */
const FRIENDLY =
  /\b(samantha|alex|zoe|karen|moira|daniel|fiona|veena|raveena|tanya|aria|jenny|guy|sara|michelle|aaron|nicky|evan|noelle|kathy|susan|victoria|fred|tom|david|zira|mark)\b/i;
const AVOID =
  /\b(compact|novelty|whisper|zarvox|trinoids|boing|bubbles|bad\s*news|good\s*news|cellos|organ|bells)\b/i;

function scoreVoice(v: SpeechSynthesisVoice, preferLang: string): number {
  let score = 0;
  const lang = v.lang || "";
  if (ENGLISH.test(lang)) score += 40;
  if (preferLang && lang.toLowerCase().startsWith(preferLang.slice(0, 2).toLowerCase()))
    score += 20;
  if (v.localService) score += 30; // on-device voices usually sound better than remote compact ones
  if (NATURAL.test(v.name)) score += 50;
  if (FRIENDLY.test(v.name)) score += 25;
  if (AVOID.test(v.name)) score -= 80;
  // Slight preference for US/GB/AU/IN English variants people know.
  if (/^en-US/i.test(lang)) score += 5;
  if (/^en-GB/i.test(lang)) score += 3;
  return score;
}

/** Voices sorted most-human first. Empty until the browser has loaded them. */
export function listSpeechVoices(): SpeechSynthesisVoice[] {
  if (typeof speechSynthesis === "undefined") return [];
  const prefer = typeof navigator !== "undefined" ? navigator.language : "en";
  return [...speechSynthesis.getVoices()].sort(
    (a, b) => scoreVoice(b, prefer) - scoreVoice(a, prefer),
  );
}

/** Resolve a saved voiceURI, else the best natural-sounding English voice. */
export function pickSpeechVoice(voiceURI: string | null): SpeechSynthesisVoice | null {
  const voices = listSpeechVoices();
  if (!voices.length) return null;
  if (voiceURI) {
    const exact = voices.find((v) => v.voiceURI === voiceURI);
    if (exact) return exact;
  }
  return voices[0] ?? null;
}

type SpeakOptions = {
  voiceURI?: string | null;
  rate?: number;
  onDone?: () => void;
  /** Read aloud can't work here at all (a phone app from before it spoke natively). */
  onUnavailable?: () => void;
};

/**
 * Whether read aloud can work here. The phone app speaks with the phone's own voice: Android's
 * WebView has no Web Speech, so `speechSynthesis` is missing or silent there.
 */
export function canReadAloud(): boolean {
  return hasNative() || typeof speechSynthesis !== "undefined";
}

/**
 * Speak text with a human-leaning voice and pacing.
 * Returns a cancel function. `onDone` runs when speech ends or errors.
 */
export function speakText(text: string, opts: SpeakOptions = {}): () => void {
  if (!hasNative()) return speakInBrowser(text, opts);
  let cancelled = false;
  let stopFallback: (() => void) | null = null;
  native("speak", { text, rate: opts.rate ?? 0.96 }).then(
    () => {
      if (!cancelled) opts.onDone?.();
    },
    () => {
      if (cancelled) return;
      // A phone app without "speak" yet: the WebView's own speech, if it has any.
      if (typeof speechSynthesis !== "undefined") stopFallback = speakInBrowser(text, opts);
      else {
        opts.onUnavailable?.();
        opts.onDone?.();
      }
    },
  );
  return () => {
    cancelled = true;
    stopFallback?.();
    void native("stopSpeaking", {}).catch(() => {});
  };
}

/** The browser's Web Speech, used everywhere but the phone app. */
function speakInBrowser(text: string, opts: SpeakOptions): () => void {
  if (typeof speechSynthesis === "undefined") {
    opts.onDone?.();
    return () => {};
  }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const voice = pickSpeechVoice(opts.voiceURI ?? null);
  if (voice) {
    u.voice = voice;
    u.lang = voice.lang || "en-US";
  } else {
    u.lang = "en-US";
  }
  // Slightly under 1.0 reads less "rushed robot"; pitch stays natural.
  u.rate = opts.rate ?? 0.96;
  u.pitch = 1;
  u.onend = () => opts.onDone?.();
  u.onerror = () => opts.onDone?.();

  // Chrome sometimes needs a tick after setting voice, and voices may load late.
  const start = () => speechSynthesis.speak(u);
  if (!voice && speechSynthesis.getVoices().length === 0) {
    const once = () => {
      speechSynthesis.removeEventListener("voiceschanged", once);
      const late = pickSpeechVoice(opts.voiceURI ?? null);
      if (late) {
        u.voice = late;
        u.lang = late.lang || u.lang;
      }
      start();
    };
    speechSynthesis.addEventListener("voiceschanged", once);
    // Fallback if voiceschanged never fires.
    setTimeout(() => {
      speechSynthesis.removeEventListener("voiceschanged", once);
      if (!speechSynthesis.speaking) start();
    }, 250);
  } else {
    start();
  }

  return () => speechSynthesis.cancel();
}
