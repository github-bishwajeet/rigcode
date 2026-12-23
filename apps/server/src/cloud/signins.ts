/**
 * The agents' sign-ins, carried between the computer and its cloud computer so the agents work
 * there without logging in again.
 *
 * - Each agent's login files (or, on a Mac, its Keychain item) are read into a bundle, encrypted
 *   with a key only this computer and the cloud computer have (AES-256-GCM), and uploaded to the
 *   private rig-cloud repo: GitHub only ever holds the ciphertext.
 * - Both sides upload theirs and take in the other's. Per agent, the newer login wins: agents
 *   that refresh their login (Claude Code, Codex) hand the newest one back, so neither side is
 *   left holding a refresh token the other already used.
 * - An agent's login only moves when its content changed, and a written file keeps the other
 *   side's time, so the two never take turns rewriting the same login.
 */
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderId } from "@rigcode/contracts";

export type Platform = "mac" | "linux";

/** One agent's login: its files by path under the home folder (Linux layout), and when it was made. */
export type SignIn = { at: number; files: Record<string, string> };
export type SignInBundle = {
  v: 1;
  from: string;
  /** By sign-in id (an agent can have more than one: Claude's account login and its settings). */
  signIns: Record<string, SignIn>;
  /** The computer's gh tokens by account, so the cloud reaches every project's repo. */
  gh?: Record<string, string>;
};

type Source =
  /** The same file on both. */
  | { file: string; mac?: string }
  /** macOS Keychain item holding the file's content; a file on Linux. */
  | { file: string; keychain: string }
  /** Only the `env` block of a JSON settings file, merged into the other side's own settings. */
  | { file: string; envOnly: true };

type Spec = {
  /** Key in the bundle. */
  id: string;
  provider: ProviderId;
  name: string;
  sources: Source[];
  /** When the login was made or last refreshed, from its content (else the file's time). */
  at?: (text: string) => number | null;
  /** Only from the computer to the cloud (its Mac storage can't be written back safely). */
  oneWay?: boolean;
};

const json = (text: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
};
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Where each agent keeps its login (checked against each CLI's code and docs, December 2026).
 * Antigravity is missing on purpose: on Linux it needs a desktop keyring a codespace doesn't have.
 */
export const SPECS: Spec[] = [
  {
    id: "claude",
    provider: "claude",
    name: "Claude Code",
    sources: [{ file: ".claude/.credentials.json", keychain: "Claude Code-credentials" }],
    // The access token's expiry moves forward with every refresh.
    at: (t) => num((json(t)?.claudeAiOauth as Record<string, unknown> | undefined)?.expiresAt),
  },
  {
    // Claude Code through Amazon Bedrock, Google Vertex or an API key: set in its settings' env
    // (CLAUDE_CODE_USE_BEDROCK, AWS_REGION, AWS_BEARER_TOKEN_BEDROCK, ANTHROPIC_API_KEY, …).
    id: "claude-settings",
    provider: "claude",
    name: "Claude Code",
    sources: [{ file: ".claude/settings.json", envOnly: true }],
    oneWay: true,
  },
  {
    id: "codex",
    provider: "codex",
    name: "Codex",
    sources: [{ file: ".codex/auth.json" }],
    at: (t) => {
      const v = json(t)?.last_refresh;
      const ms = typeof v === "string" ? Date.parse(v) : Number.NaN;
      return Number.isFinite(ms) ? ms : null;
    },
  },
  {
    id: "gemini",
    provider: "gemini",
    name: "Gemini CLI",
    sources: [{ file: ".gemini/oauth_creds.json" }, { file: ".gemini/google_accounts.json" }],
    at: (t) => num(json(t)?.expiry_date),
  },
  {
    id: "cursor",
    provider: "cursor",
    name: "Cursor",
    // On a Mac the tokens are separate Keychain items; the cloud gets them as Linux's auth.json.
    sources: [{ file: ".config/cursor/auth.json", keychain: "cursor:composite" }],
    oneWay: true,
  },
  {
    id: "opencode",
    provider: "opencode",
    name: "OpenCode",
    sources: [{ file: ".local/share/opencode/auth.json" }],
  },
  {
    id: "kiro",
    provider: "kiro",
    name: "Kiro",
    sources: [
      {
        file: ".local/share/kiro-cli/data.sqlite3",
        mac: "Library/Application Support/kiro-cli/data.sqlite3",
      },
    ],
  },
  { id: "pi", provider: "pi", name: "Pi", sources: [{ file: ".pi/agent/auth.json" }] },
  { id: "grok", provider: "grok", name: "Grok", sources: [{ file: ".grok/auth.json" }] },
  {
    id: "fx",
    provider: "fx",
    name: "fx",
    sources: [
      { file: ".fx/auth.json" },
      { file: ".fx/google-auth.json" },
      { file: ".fx/chatgpt-auth.json" },
      { file: ".fx/grok-auth.json" },
    ],
  },
  { id: "muse", provider: "muse", name: "Muse", sources: [{ file: ".config/muse/auth.json" }] },
];

// ---------- Keychain (macOS) ----------

export type Keychain = {
  read(service: string): Promise<string | null>;
  write(service: string, value: string): Promise<boolean>;
};

/** Raised when the user said no to Rig reading a Keychain item; Rig stops asking. */
export class KeychainDenied extends Error {}

function securityRun(args: string[], input?: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = spawn("/usr/bin/security", args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => {
      out += d;
    });
    p.on("error", () => resolve({ code: -1, out: "" }));
    p.on("close", (code) => resolve({ code: code ?? -1, out }));
    p.stdin.end(input ?? "");
  });
}

/** Single-quoted for `security -i`, which reads its commands like a shell. */
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export const macKeychain: Keychain = {
  async read(service) {
    const r = await securityRun(["find-generic-password", "-s", service, "-w"]);
    // 128: the user pressed Deny (or cancelled) in the Keychain prompt.
    if (r.code === 128 || r.code === 51) throw new KeychainDenied(service);
    if (r.code !== 0) return null;
    return r.out.replace(/\n$/, "");
  },
  async write(service, value) {
    // Through stdin, so the login never appears in the process list.
    const account = userInfo().username;
    const r = await securityRun(
      ["-i"],
      `add-generic-password -U -s ${quote(service)} -a ${quote(account)} -w ${quote(value)}\n`,
    );
    return r.code === 0;
  },
};

/** Cursor keeps its access and refresh tokens as two Keychain items; Linux wants one file. */
async function readCursorKeychain(kc: Keychain): Promise<string | null> {
  const accessToken = await kc.read("cursor-access-token");
  const refreshToken = await kc.read("cursor-refresh-token");
  if (!accessToken && !refreshToken) return null;
  return `${JSON.stringify({ accessToken, refreshToken }, null, 2)}`;
}

// ---------- Reading and writing ----------

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** This machine's logins. Agents with none are left out. */
export async function readSignIns(opts: {
  platform: Platform;
  home?: string;
  keychain?: Keychain;
  /** Keychain items not to read (the user said no once). */
  skipKeychain?: Set<string>;
  from: string;
}): Promise<{ bundle: SignInBundle; denied: string[] }> {
  const home = opts.home ?? homedir();
  const kc = opts.keychain ?? macKeychain;
  const out: SignInBundle = { v: 1, from: opts.from, signIns: {} };
  const denied: string[] = [];
  for (const spec of SPECS) {
    const files: Record<string, string> = {};
    let at = 0;
    for (const src of spec.sources) {
      let body: Buffer | null = null;
      let mtime = 0;
      if (opts.platform === "mac" && "keychain" in src) {
        if (opts.skipKeychain?.has(src.keychain)) continue;
        try {
          const text =
            src.keychain === "cursor:composite"
              ? await readCursorKeychain(kc)
              : await kc.read(src.keychain);
          if (text) body = Buffer.from(text);
        } catch (e) {
          if (e instanceof KeychainDenied) denied.push(src.keychain);
        }
        // Claude Code falls back to the Linux file when the Keychain is locked.
        if (!body) ({ body, mtime } = readFile(join(home, src.file)));
      } else {
        const rel = opts.platform === "mac" && "mac" in src && src.mac ? src.mac : src.file;
        ({ body, mtime } = readFile(join(home, rel)));
        if (body && "envOnly" in src) {
          const env = json(body.toString("utf8"))?.env;
          body =
            env && typeof env === "object" && Object.keys(env).length
              ? Buffer.from(JSON.stringify({ env }))
              : null;
        }
      }
      if (!body) continue;
      files[src.file] = body.toString("base64");
      at = Math.max(at, spec.at?.(body.toString("utf8")) ?? mtime);
    }
    if (Object.keys(files).length) out.signIns[spec.id] = { at: at || Date.now(), files };
  }
  return { bundle: out, denied };
}

function readFile(path: string): { body: Buffer | null; mtime: number } {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > 8 * 1024 * 1024) return { body: null, mtime: 0 };
    return { body: readFileSync(path), mtime: st.mtimeMs };
  } catch {
    return { body: null, mtime: 0 };
  }
}

/**
 * Takes in the other side's logins that are newer than this machine's. Returns the agents whose
 * login changed here.
 */
export async function applySignIns(opts: {
  incoming: SignInBundle;
  mine: SignInBundle;
  platform: Platform;
  home?: string;
  keychain?: Keychain;
}): Promise<ProviderId[]> {
  const home = opts.home ?? homedir();
  const kc = opts.keychain ?? macKeychain;
  const changed: ProviderId[] = [];
  for (const spec of SPECS) {
    const theirs = opts.incoming.signIns[spec.id];
    if (!theirs) continue;
    const ours = opts.mine.signIns[spec.id];
    if (ours && sameFiles(ours, theirs)) continue;
    if (ours && ours.at >= theirs.at) continue;
    // A one-way login never goes back to the computer.
    if (spec.oneWay && opts.platform === "mac") continue;
    let wrote = false;
    for (const src of spec.sources) {
      const b64 = theirs.files[src.file];
      if (b64 === undefined) continue;
      const body = Buffer.from(b64, "base64");
      if (opts.platform === "mac" && "keychain" in src) {
        if (await kc.write(src.keychain, body.toString("utf8"))) wrote = true;
        continue;
      }
      const rel = opts.platform === "mac" && "mac" in src && src.mac ? src.mac : src.file;
      const path = join(home, rel);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if ("envOnly" in src) {
        // Merged into this side's own settings: only the env block comes from the other side.
        const have = existsSync(path) ? (json(readFileSync(path, "utf8")) ?? {}) : {};
        const env = (json(body.toString("utf8"))?.env ?? {}) as Record<string, unknown>;
        writeFileSync(path, `${JSON.stringify({ ...have, env }, null, 2)}\n`, { mode: 0o600 });
      } else writeFileSync(path, body, { mode: 0o600 });
      chmodSync(path, 0o600);
      // Keep the other side's time, so this copy doesn't look newer than the one it came from.
      const t = new Date(theirs.at);
      try {
        utimesSync(path, t, t);
      } catch {}
      wrote = true;
    }
    if (wrote && !changed.includes(spec.provider)) changed.push(spec.provider);
  }
  if (opts.platform === "linux" && changed.includes("gemini")) ensureGeminiSettings(home);
  return changed;
}

function sameFiles(a: SignIn, b: SignIn) {
  const ka = Object.keys(a.files).sort();
  const kb = Object.keys(b.files).sort();
  return ka.join() === kb.join() && ka.every((k) => a.files[k] === b.files[k]);
}

/** Gemini CLI asks which way to sign in unless its settings say: the Google login it was given. */
function ensureGeminiSettings(home: string) {
  const path = join(home, ".gemini", "settings.json");
  const have = existsSync(path) ? json(readFileSync(path, "utf8")) : null;
  const security = (have?.security ?? {}) as Record<string, unknown>;
  const auth = (security.auth ?? {}) as Record<string, unknown>;
  if (auth.selectedType) return;
  const next = {
    ...have,
    security: { ...security, auth: { ...auth, selectedType: "oauth-personal" } },
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
}

/** A fingerprint of the logins, to upload only when one changed. */
export function bundleHash(b: SignInBundle): string {
  const parts = Object.entries(b.signIns)
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(
      ([p, s]) =>
        `${p}:${Object.entries(s?.files ?? {})
          .map(([f, v]) => `${f}=${sha(v)}`)
          .join(",")}`,
    );
  const gh = Object.entries(b.gh ?? {})
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(([a, t]) => `gh:${a}=${sha(t)}`);
  return sha([...parts, ...gh].join("\n"));
}

/** Which agents have a login in the bundle, by name. */
export const signedInNames = (b: SignInBundle) => [
  ...new Set(SPECS.filter((s) => b.signIns[s.id]).map((s) => s.name)),
];

// ---------- Encryption ----------

export const newSignInKey = () => randomBytes(32).toString("base64");

export function sealBundle(b: SignInBundle, keyB64: string): Buffer {
  const key = Buffer.from(keyB64, "base64");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(b), "utf8"), c.final()]);
  return Buffer.concat([Buffer.from("RIG1"), iv, c.getAuthTag(), body]);
}

export function openBundle(data: Buffer, keyB64: string): SignInBundle | null {
  try {
    if (data.subarray(0, 4).toString() !== "RIG1") return null;
    const key = Buffer.from(keyB64, "base64");
    const iv = data.subarray(4, 16);
    const tag = data.subarray(16, 32);
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAuthTag(tag);
    const text = Buffer.concat([d.update(data.subarray(32)), d.final()]).toString("utf8");
    const b = JSON.parse(text) as SignInBundle;
    return b?.v === 1 && b.signIns ? b : null;
  } catch {
    return null;
  }
}
