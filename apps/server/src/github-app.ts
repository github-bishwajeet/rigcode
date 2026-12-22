import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GitHubAppStatus } from "@rigcode/contracts";
import { dataDir } from "./config.js";

/**
 * The rig-code GitHub App. Once someone signs in to it and installs it on a repo, Rig opens pull
 * requests and posts reviews there as rig-code[bot], and commits made in Rig credit it.
 *
 * The app's private key lives in Rig's token service (apps/github), never here. Rig signs the
 * person in with GitHub's device flow, which gives a user token that only reaches repos the app is
 * installed on, and trades it at the service for an installation token for one repo at a time.
 */
export const APP_SLUG = "rig-code";
export const APP_CLIENT_ID = "Iv23livQk61MCricf02N";
export const BOT_ID = 371930541;
export const BOT_LOGIN = `${APP_SLUG}[bot]`;
export const BOT_TRAILER = `Co-authored-by: ${BOT_LOGIN} <${BOT_ID}+${BOT_LOGIN}@users.noreply.github.com>`;
export const INSTALL_URL = `https://github.com/apps/${APP_SLUG}/installations/new`;
const SERVICE = process.env.RIG_GITHUB_SERVICE ?? "https://github.jeetstack.com";
const UA = "rig";

type Saved = {
  token?: string;
  expiresAt?: number;
  refreshToken?: string;
  refreshExpiresAt?: number;
  login?: string;
  /** Credit rig-code[bot] in commits made in Rig. On unless turned off. */
  credit?: boolean;
};

type Pending = {
  deviceCode: string;
  userCode: string;
  url: string;
  expiresAt: number;
  interval: number;
  error?: string;
};

const file = () => join(dataDir(), "github-app.json");

export class GitHubApp {
  private saved: Saved = {};
  private pending: Pending | null = null;
  private tokens = new Map<string, { token: string; expiresAt: number } | null>();
  private loaded = false;

  constructor(private fetchImpl: typeof fetch = fetch) {}

  private load(): Saved {
    if (!this.loaded) {
      this.loaded = true;
      try {
        if (existsSync(file())) this.saved = JSON.parse(readFileSync(file(), "utf8")) as Saved;
      } catch {
        this.saved = {};
      }
    }
    return this.saved;
  }

  private save(next: Saved) {
    this.saved = next;
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(file(), JSON.stringify(next), { mode: 0o600 });
    try {
      chmodSync(file(), 0o600);
    } catch {}
  }

  get connected() {
    return !!this.load().token;
  }

  /** Whether commits made in Rig credit rig-code[bot]. */
  get credit() {
    return this.load().credit !== false;
  }

  status(): GitHubAppStatus {
    const s = this.load();
    const p = this.pending;
    return {
      slug: APP_SLUG,
      connected: !!s.token,
      login: s.login ?? null,
      credit: this.credit,
      installUrl: INSTALL_URL,
      pending:
        p && p.expiresAt > Date.now()
          ? { userCode: p.userCode, url: p.url, expiresAt: p.expiresAt, error: p.error ?? null }
          : null,
    };
  }

  setCredit(on: boolean) {
    this.save({ ...this.load(), credit: on });
    return this.status();
  }

  disconnect() {
    const { credit } = this.load();
    this.pending = null;
    this.tokens.clear();
    if (credit === false) this.save({ credit });
    else rmSync(file(), { force: true });
    this.saved = credit === false ? { credit } : {};
    return this.status();
  }

  /** Starts GitHub's device sign-in: the person enters `userCode` at `url`. */
  async connect(): Promise<GitHubAppStatus> {
    const r = await this.fetchImpl("https://github.com/login/device/code", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({ client_id: APP_CLIENT_ID }),
    });
    const body = (await r.json()) as {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      expires_in?: number;
      interval?: number;
      error_description?: string;
    };
    if (!body.device_code || !body.user_code)
      throw new Error(body.error_description ?? "GitHub didn't start the sign-in. Try again.");
    const pending: Pending = {
      deviceCode: body.device_code,
      userCode: body.user_code,
      url: body.verification_uri ?? "https://github.com/login/device",
      expiresAt: Date.now() + (body.expires_in ?? 900) * 1000,
      interval: Math.max(5, body.interval ?? 5),
    };
    this.pending = pending;
    void this.poll(pending);
    return this.status();
  }

  private async poll(p: Pending) {
    while (this.pending === p && Date.now() < p.expiresAt) {
      await new Promise((r) => setTimeout(r, p.interval * 1000));
      if (this.pending !== p) return;
      let body: Record<string, unknown>;
      try {
        const r = await this.fetchImpl("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            "user-agent": UA,
          },
          body: JSON.stringify({
            client_id: APP_CLIENT_ID,
            device_code: p.deviceCode,
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          }),
        });
        body = (await r.json()) as Record<string, unknown>;
      } catch {
        continue; // offline for a moment; keep trying until the code expires
      }
      if (body.error === "authorization_pending") continue;
      if (body.error === "slow_down") {
        p.interval += 5;
        continue;
      }
      if (typeof body.access_token !== "string") {
        p.error =
          body.error === "access_denied"
            ? "Sign-in was cancelled on GitHub."
            : String(body.error_description ?? body.error ?? "Sign-in failed");
        return;
      }
      this.store(body);
      this.save({ ...this.saved, login: await this.whoami().catch(() => undefined) });
      this.pending = null;
      return;
    }
  }

  private store(body: Record<string, unknown>) {
    const now = Date.now();
    const num = (v: unknown) => (typeof v === "number" ? v : undefined);
    const exp = num(body.expires_in);
    const rexp = num(body.refresh_token_expires_in);
    this.save({
      ...this.load(),
      token: String(body.access_token),
      expiresAt: exp ? now + exp * 1000 : undefined,
      refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
      refreshExpiresAt: rexp ? now + rexp * 1000 : undefined,
    });
    this.tokens.clear();
  }

  private async whoami(): Promise<string | undefined> {
    const token = await this.userToken();
    if (!token) return undefined;
    const r = await this.fetchImpl("https://api.github.com/user", {
      headers: { authorization: `Bearer ${token}`, "user-agent": UA },
    });
    return r.ok ? ((await r.json()) as { login?: string }).login : undefined;
  }

  /** The signed-in person's app token, renewed through the service when it has expired. */
  private async userToken(): Promise<string | null> {
    const s = this.load();
    if (!s.token) return null;
    if (!s.expiresAt || s.expiresAt - 5 * 60_000 > Date.now()) return s.token;
    if (!s.refreshToken || (s.refreshExpiresAt && s.refreshExpiresAt < Date.now())) {
      this.disconnect(); // signed out on GitHub's side; sign in again
      return null;
    }
    const r = await this.fetchImpl(`${SERVICE}/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({ refresh_token: s.refreshToken }),
    });
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (r.status === 401) {
      this.disconnect();
      return null;
    }
    if (typeof body.access_token !== "string") return null;
    this.store(body);
    return this.saved.token ?? null;
  }

  /**
   * A token that acts as rig-code[bot] in `repo` ("owner/name"), or null when the app isn't
   * installed there, the person can't push there, or nobody is signed in to the app.
   */
  async botToken(repo: string): Promise<string | null> {
    const cached = this.tokens.get(repo);
    if (cached === null && this.tokens.has(repo)) return null;
    if (cached && cached.expiresAt - 5 * 60_000 > Date.now()) return cached.token;
    const user = await this.userToken();
    if (!user) return null;
    const r = await this.fetchImpl(`${SERVICE}/token`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${user}`,
        "content-type": "application/json",
        "user-agent": UA,
      },
      body: JSON.stringify({ repo }),
    });
    const body = (await r.json().catch(() => ({}))) as {
      token?: string;
      expiresAt?: string;
      error?: string;
    };
    if (body.token) {
      const hit = { token: body.token, expiresAt: Date.parse(body.expiresAt ?? "") || 0 };
      this.tokens.set(repo, hit);
      return hit.token;
    }
    if (r.status === 401) this.disconnect();
    else if (body.error === "not-installed" || body.error === "no-access") {
      // Remembered for a few minutes so every gh call doesn't ask again.
      this.tokens.set(repo, null);
      setTimeout(
        () => this.tokens.get(repo) === null && this.tokens.delete(repo),
        3 * 60_000,
      ).unref?.();
    }
    return null;
  }
}

export const githubApp = new GitHubApp();

/** Lets `rig-gh` (run by agents) ask this server for a bot token. Random per launch. */
export const AGENT_KEY = randomBytes(24).toString("base64url");

/**
 * `rig-gh`: gh, but as rig-code[bot] where the app is installed. Agents get it on their PATH and
 * are told to use it for anything that writes to GitHub.
 */
export function installRigGh(port: number): string {
  const bin = join(dataDir(), "bin");
  mkdirSync(bin, { recursive: true });
  const sh = `#!/bin/sh
# gh as rig-code[bot] where the Rig GitHub App is installed; as you everywhere else.
repo=""
prev=""
for a in "$@"; do
  case "$prev" in -R|--repo) repo="$a" ;; esac
  case "$a" in --repo=*) repo="\${a#--repo=}" ;; esac
  prev="$a"
done
t=$(curl -fsS -m 20 -X POST "$RIG_AGENT_URL/__rig/github-app/token" \\
  -H "x-rig-agent-key: $RIG_AGENT_KEY" \\
  --data-urlencode "cwd=$PWD" --data-urlencode "repo=$repo" 2>/dev/null)
code=$?
if [ -n "$t" ]; then GH_TOKEN="$t" exec gh "$@"; fi
if [ "$code" = 22 ]; then
  echo "rig-gh: the rig-code app isn't installed on this repo, so this runs as you." >&2
else
  echo "rig-gh: couldn't reach Rig (a sandbox may be blocking the network), so this runs as you." >&2
fi
exec gh "$@"
`;
  const cmd = `@echo off\r
rem gh as rig-code[bot] where the Rig GitHub App is installed; as you everywhere else.\r
for /f "usebackq delims=" %%t in (\`powershell -NoProfile -Command "try { (Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($env:RIG_AGENT_URL + '/__rig/github-app/token') -Headers @{'x-rig-agent-key'=$env:RIG_AGENT_KEY} -Body @{cwd=(Get-Location).Path; repo=''}).Content } catch {}"\`) do set "GH_TOKEN=%%t"\r
gh %*\r
`;
  writeFileSync(join(bin, "rig-gh"), sh, { mode: 0o755 });
  writeFileSync(join(bin, "rig-gh.cmd"), cmd);
  process.env.RIG_AGENT_URL = `http://127.0.0.1:${port}`;
  process.env.RIG_AGENT_KEY = AGENT_KEY;
  const sep = process.platform === "win32" ? ";" : ":";
  if (!(process.env.PATH ?? "").split(sep).includes(bin))
    process.env.PATH = `${bin}${sep}${process.env.PATH ?? ""}`;
  return bin;
}

/** Adds a trailer line to a commit message, once, keeping any trailers already at the end. */
export function withTrailer(message: string, trailer: string): string {
  const msg = message.trimEnd();
  if (!msg || msg.includes(trailer)) return message;
  const last = msg.split(/\n\s*\n/).pop() ?? "";
  const trailers = msg.includes("\n") && last.split("\n").every((l) => /^[\w-]+: \S/.test(l));
  return `${msg}${trailers ? "\n" : "\n\n"}${trailer}`;
}

/**
 * Claude Code writes its own credit into commits and pull requests; this adds rig-code[bot]
 * next to Claude's. (Setting it replaces Claude Code's default text, so Claude's is kept here.)
 */
export function claudeAttribution(): { commit: string; pr: string } | undefined {
  if (!githubApp.credit) return undefined;
  return {
    commit: `Co-Authored-By: Claude <noreply@anthropic.com>\n${BOT_TRAILER}`,
    pr: "🤖 Generated with [Claude Code](https://claude.com/claude-code) in [Rig](https://jeetstack.com/rig)",
  };
}

/** The note at the end of pull requests opened from Rig. */
export const RIG_FOOTER = "Made with [Rig](https://jeetstack.com/rig)";

export function withRigFooter(body: string): string {
  if (body.includes("jeetstack.com/rig")) return body;
  return body.trim() ? `${body.trimEnd()}\n\n${RIG_FOOTER}` : RIG_FOOTER;
}

/**
 * Git and GitHub only read co-author lines in a commit message's last paragraph, and agents like
 * to pass each one as its own `git commit -m` (each -m is a paragraph), which drops all but one.
 */
const TRAILER_FORMAT =
  "Keep all Co-authored-by lines together as the last paragraph of a commit message, one per line with no blank lines between them. With git commit, put them all in a single -m (or use a heredoc), never one -m each.";

/**
 * What agents are told: credit rig-code[bot] in commits (unless that's turned off), and when the
 * app is connected, post through `rig-gh` so it shows as rig-code[bot].
 */
export function agentGitHubNote(trailer = true): string {
  return [
    githubApp.connected
      ? "Rig's GitHub App (rig-code) may be installed on this repo. For gh commands that write to GitHub (pr create, pr comment, pr review, issue comment, and so on), run `rig-gh` with the same arguments instead of `gh`. It posts as rig-code[bot] where the app is installed and as the user everywhere else. Reading with plain gh is fine."
      : "",
    trailer && githubApp.credit
      ? `When you write a git commit message, end it with this trailer line (after any others): ${BOT_TRAILER}`
      : "",
    githubApp.credit ? TRAILER_FORMAT : "",
  ]
    .filter(Boolean)
    .join("\n");
}
