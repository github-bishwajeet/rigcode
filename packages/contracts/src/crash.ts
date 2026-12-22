/**
 * Opt-in crash reports. Each part of Rig that hits an unexpected error writes a report to the
 * data folder (crashes/); the server sends them to jeetstack.com/api/rig-crash once the user has
 * said yes, and deletes them if they said no. Everything is scrubbed first: see scrubCrashText.
 */
export type CrashSource = "server" | "desktop" | "window" | "phone";

export type CrashReport = {
  source: CrashSource;
  /** The error's message, scrubbed and cut to MAX_MESSAGE. */
  message: string;
  /** Stack frames reduced to function and file name with line, scrubbed. */
  stack: string;
  version: string;
  platform: "mac" | "windows" | "linux" | "other";
  at: number;
};

export const CRASH_ENDPOINT = "https://jeetstack.com/api/rig-crash";
const MAX_MESSAGE = 300;
const MAX_FRAMES = 12;

/**
 * Removes what could identify a person or leak their work from crash text: paths under the home
 * folder (and the user name anywhere), emails, URLs' query strings, and anything shaped like a
 * token or key. What's left is the error type, its message and where in Rig's code it happened.
 */
export function scrubCrashText(text: string, home?: string): string {
  let t = text;
  if (home && home.length > 1) {
    t = t.split(home).join("~");
    const user = home.split(/[\\/]/).filter(Boolean).pop();
    if (user && user.length > 2) t = t.replace(new RegExp(escapeRegExp(user), "gi"), "<user>");
  }
  return (
    t
      // Home folders not matched above (another account, Windows forms, forward slashes).
      .replace(
        /(\/Users\/|\/home\/|[A-Za-z]:\\Users\\|[A-Za-z]:\/Users\/)[^/\\\s'"`)]+/gi,
        "$1<user>",
      )
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
      .replace(/(https?:\/\/[^\s?#'"`]+)[?#][^\s'"`]*/g, "$1?<query>")
      // Tokens, keys, hashes: long runs of base64/hex/url-safe characters.
      .replace(/\b(gh[pousr]_|github_pat_|sk-|xox[abpr]-|AKIA)[\w-]+/g, "<token>")
      .replace(/[A-Za-z0-9+/_=-]{32,}/g, "<redacted>")
  );
}

/** A stack trace cut to its frames, each kept as "function (file:line:col)" with only the file name. */
export function scrubStack(stack: string | undefined, home?: string): string {
  if (!stack) return "";
  const frames = stack
    .split("\n")
    .filter((l) => /^\s*at\s|@/.test(l))
    .slice(0, MAX_FRAMES)
    .map((l) => {
      const line = l.trim();
      // "at fn (/path/to/file.js:1:2)" / "at /path/file.js:1:2" / "fn@https://host/file.js:1:2"
      const m =
        /^(?:at\s+)?(.*?)\s*\(?((?:[a-z]+:\/\/)?[^\s()]*?)([^/\\\s()]+):(\d+)(?::(\d+))?\)?$/.exec(
          line.replace(/^at\s+/, "at "),
        );
      if (!m) return scrubCrashText(line, home);
      const fn = (m[1] ?? "")
        .replace(/^at\s*/, "")
        .replace(/@$/, "")
        .trim();
      const where = `${m[3]}:${m[4]}${m[5] ? `:${m[5]}` : ""}`;
      return `at ${fn ? `${scrubCrashText(fn, home)} (${where})` : where}`;
    });
  return frames.join("\n");
}

export function crashMessage(error: unknown, home?: string): string {
  const raw =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : typeof error === "string"
        ? error
        : safeString(error);
  const msg = scrubCrashText(raw, home);
  return msg.length > MAX_MESSAGE ? `${msg.slice(0, MAX_MESSAGE)}…` : msg;
}

export function crashPlatform(platform: string): CrashReport["platform"] {
  if (platform === "darwin") return "mac";
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return "other";
}

function safeString(v: unknown): string {
  try {
    return typeof v === "object" ? JSON.stringify(v).slice(0, MAX_MESSAGE) : String(v);
  } catch {
    return "Unknown error";
  }
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
