/**
 * The snapshot this computer leaves for its cloud computer: what the agents need to carry on as
 * if they were here. Text, small, and without secrets:
 *
 * - git/     branch and commit, uncommitted changes (a patch), commits not pushed yet (a bundle),
 *            and untracked text files git doesn't ignore;
 * - threads.json and sessions/  Rig's threads of the project, and Claude Code / Codex session
 *            files so those agents remember the conversation;
 * - context/ what the agents read here (global CLAUDE.md, AGENTS.md, GEMINI.md, Claude's memory
 *            for the project) and computer.md, a description of this computer.
 *
 * Files whose name or content looks like a secret (.env, keys, tokens) are left out.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, homedir, hostname, platform, release, totalmem, type } from "node:os";
import { dirname, join, relative } from "node:path";
import type { Project, Thread, ThreadEvent } from "@rigcode/contracts";
import { VERSION } from "../config.js";
import type { Store } from "../store.js";
import { run } from "./gh.js";

export const MAX_FILE = 1024 * 1024;
const MAX_UNTRACKED_TOTAL = 20 * 1024 * 1024;
const MAX_PATCH = 20 * 1024 * 1024;
const MAX_BUNDLE = 50 * 1024 * 1024;
const MAX_SESSION = 25 * 1024 * 1024;
const MAX_EVENTS_PER_THREAD = 3000;

/** File names that usually hold secrets. */
const SECRET_NAME =
  /(^|\/)(\.env(\..*)?|\.envrc|.*\.(pem|key|p12|pfx|keystore|jks|ppk|kdbx)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.netrc|\.npmrc|\.pypirc|credentials(\.json)?|secrets?\.(json|ya?ml|toml)|service-account.*\.json|\.git-credentials)$/i;

/** Content that looks like a credential. */
const SECRET_TEXT = new RegExp(
  [
    "-----BEGIN [A-Z ]*PRIVATE KEY-----",
    "\\bgh[pousr]_[A-Za-z0-9]{30,}",
    "\\bgithub_pat_[A-Za-z0-9_]{40,}",
    "\\bsk-ant-[A-Za-z0-9_-]{20,}",
    "\\bsk-(proj-)?[A-Za-z0-9_-]{32,}",
    "\\bAKIA[0-9A-Z]{16}\\b",
    "\\bxox[abposr]-[A-Za-z0-9-]{10,}",
    "\\bAIza[0-9A-Za-z_-]{35}\\b",
    "\\bglpat-[A-Za-z0-9_-]{20,}",
    "\\bnpm_[A-Za-z0-9]{36}\\b",
    "\\b(sk|rk)_(live|test)_[A-Za-z0-9]{20,}",
    // Linear, Atlassian (Jira, Bitbucket), Slack apps, Hugging Face, DigitalOcean, Supabase,
    // Groq, Replicate, Perplexity, xAI, Postman, SendGrid, Twilio, Discord bot tokens.
    "\\blin_(api|oauth)_[A-Za-z0-9]{32,}",
    "\\bATAT[A-Za-z0-9_=-]{30,}",
    "\\bATBB[A-Za-z0-9_=-]{24,}",
    "\\bxapp-[A-Za-z0-9-]{20,}",
    "\\bhf_[A-Za-z0-9]{30,}",
    "\\bdo[opr]_v1_[a-f0-9]{40,}",
    "\\bsbp_[a-f0-9]{30,}",
    "\\bgsk_[A-Za-z0-9]{40,}",
    "\\br8_[A-Za-z0-9]{30,}",
    "\\bpplx-[A-Za-z0-9]{40,}",
    "\\bxai-[A-Za-z0-9]{40,}",
    "\\bPMAK-[a-f0-9-]{30,}",
    "\\bSG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}",
    "\\bSK[a-f0-9]{32}\\b",
    "\\b[MN][A-Za-z0-9_-]{23,25}\\.[A-Za-z0-9_-]{6}\\.[A-Za-z0-9_-]{27,}",
  ].join("|"),
);

/** Replaces anything that looks like a credential, for transcripts that quote tool output. */
export function redactSecrets(text: string): string {
  return text.replace(new RegExp(SECRET_TEXT.source, "g"), "[removed by Rig]");
}

export function looksSecret(name: string, text?: string): boolean {
  return SECRET_NAME.test(name) || (text !== undefined && SECRET_TEXT.test(text));
}

const isBinary = (buf: Buffer) => buf.subarray(0, 8000).includes(0);

/** Claude Code's folder name for a working directory: every non-alphanumeric becomes "-". */
export const claudeProjectDir = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

/** Patch minus the files whose changes look like they add a secret. */
export function dropSecretHunks(patch: string): { patch: string; dropped: string[] } {
  const parts = patch.split(/(?=^diff --git )/m);
  const dropped: string[] = [];
  const kept = parts.filter((p) => {
    const added = p
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .join("\n");
    const name = /^diff --git a\/(.+?) b\//.exec(p)?.[1] ?? "";
    if (p.startsWith("diff --git ") && (looksSecret(name) || SECRET_TEXT.test(added))) {
      dropped.push(name);
      return false;
    }
    return true;
  });
  return { patch: kept.join(""), dropped };
}

/**
 * Where the cloud computer gets a project's code: its GitHub repo (with the gh account that can
 * reach it), or, for a project that isn't on GitHub, a branch of the private rig-cloud repo this
 * computer pushes the project's commits to.
 */
export type CodeSource =
  | { kind: "github"; owner: string; repo: string; account: string }
  | { kind: "rig-cloud"; branch: string };

export type SnapshotMeta = {
  version: 1;
  generation: number;
  takenAt: number;
  computer: string;
  rigVersion: string;
  project: { id: string; name: string; source: CodeSource };
  git: {
    branch: string | null;
    head: string | null;
    /** Commits on HEAD that aren't on any remote are in git/unpushed.bundle. */
    unpushed: number;
    wip: boolean;
    untracked: number;
  };
  /** The cloud work this computer has taken in; the cloud only takes a new snapshot after that. */
  ackCloudExport: string | null;
  settings: { idleMinutes: number };
  skipped: string[];
};

export type ThreadsFile = { threads: { thread: Thread; events: ThreadEvent[] }[] };

async function gitOut(cwd: string, args: string[], timeoutMs = 30_000) {
  const r = await run("git", args, { cwd, timeoutMs });
  return r.code === 0 ? r.stdout : null;
}

/** Writes the project's snapshot into `out` (emptied first). */
export async function buildSnapshot(opts: {
  store: Store;
  project: Project;
  out: string;
  source: CodeSource;
  computer: string;
  ackCloudExport: string | null;
  idleMinutes: number;
  home?: string;
}): Promise<SnapshotMeta> {
  const { project, out } = opts;
  const home = opts.home ?? homedir();
  for (const name of existsSync(out) ? readdirSync(out) : [])
    if (name !== ".git") rmSync(join(out, name), { recursive: true, force: true });
  mkdirSync(join(out, "git"), { recursive: true });
  const skipped: string[] = [];
  const cwd = project.path;

  // ---- git ----
  const branch =
    (await gitOut(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]))?.trim() || null;
  const head = (await gitOut(cwd, ["rev-parse", "--verify", "HEAD"]))?.trim() || null;
  let unpushed = 0;
  let wip = false;
  let untracked = 0;
  if (head) {
    // Not on GitHub: the cloud gets every commit from the rig-cloud branch instead.
    unpushed =
      opts.source.kind === "rig-cloud"
        ? 0
        : Number(
            (await gitOut(cwd, ["rev-list", "--count", "HEAD", "--not", "--remotes"]))?.trim() ?? 0,
          );
    if (unpushed > 0) {
      const file = join(out, "git", "unpushed.bundle");
      const r = await run("git", ["bundle", "create", file, "HEAD", "--not", "--remotes"], {
        cwd,
        timeoutMs: 60_000,
      });
      if (r.code !== 0 || !existsSync(file) || statSync(file).size > MAX_BUNDLE) {
        rmSync(file, { force: true });
        skipped.push(`${unpushed} unpushed commits (too big or unreadable)`);
        unpushed = 0;
      }
    }
    const patch = (await gitOut(cwd, ["diff", "--binary", "HEAD"], 60_000)) ?? "";
    if (patch.length > MAX_PATCH) skipped.push("uncommitted changes (over 20 MB)");
    else if (patch) {
      const clean = dropSecretHunks(patch);
      for (const f of clean.dropped) skipped.push(`changes to ${f} (looks like a secret)`);
      if (clean.patch) {
        writeFileSync(join(out, "git", "wip.patch"), clean.patch);
        wip = true;
      }
    }
  }
  const others = (await gitOut(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])) ?? "";
  let total = 0;
  for (const rel of others.split("\0").filter(Boolean)) {
    const abs = join(cwd, rel);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (looksSecret(rel)) {
      skipped.push(`${rel} (looks like a secret)`);
      continue;
    }
    if (st.size > MAX_FILE || total + st.size > MAX_UNTRACKED_TOTAL) {
      skipped.push(`${rel} (too big)`);
      continue;
    }
    const buf = readFileSync(abs);
    if (isBinary(buf)) {
      skipped.push(`${rel} (binary)`);
      continue;
    }
    if (looksSecret(rel, buf.toString("utf8"))) {
      skipped.push(`${rel} (looks like a secret)`);
      continue;
    }
    const dest = join(out, "git", "untracked", rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
    total += st.size;
    untracked++;
  }

  // ---- threads and agent sessions ----
  const threads = opts.store.listThreads().filter((t) => t.projectId === project.id);
  const file: ThreadsFile = { threads: [] };
  for (const thread of threads) {
    const events = opts.store.eventsAfter(
      thread.id,
      Math.max(0, thread.lastSeq - MAX_EVENTS_PER_THREAD),
    );
    file.threads.push({ thread, events });
    if (!thread.sessionId) continue;
    const sid = thread.sessionId;
    if (thread.provider === "claude") {
      const cwdOf = thread.worktree?.path ?? cwd;
      const src = join(home, ".claude", "projects", claudeProjectDir(cwdOf), `${sid}.jsonl`);
      copySession(src, join(out, "sessions", "claude", `${sid}.jsonl`), skipped);
    } else if (thread.provider === "codex") {
      const src = findCodexSession(join(home, ".codex", "sessions"), sid);
      if (src)
        copySession(
          src,
          join(out, "sessions", "codex", src.split("/").pop() ?? `${sid}.jsonl`),
          skipped,
        );
    }
  }
  writeFileSync(join(out, "threads.json"), redactSecrets(JSON.stringify(file)));

  // ---- what the agents read here ----
  const ctx = join(out, "context");
  mkdirSync(ctx, { recursive: true });
  const copyText = (src: string, dest: string) => {
    try {
      const st = statSync(src);
      if (!st.isFile() || st.size > MAX_FILE) return;
      const text = readFileSync(src, "utf8");
      if (looksSecret(src, text))
        return void skipped.push(`${src.replace(home, "~")} (looks like a secret)`);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, text);
    } catch {}
  };
  copyText(join(home, ".claude", "CLAUDE.md"), join(ctx, "claude", "CLAUDE.md"));
  copyText(join(home, ".codex", "AGENTS.md"), join(ctx, "codex", "AGENTS.md"));
  copyText(join(home, ".gemini", "GEMINI.md"), join(ctx, "gemini", "GEMINI.md"));
  const memory = join(home, ".claude", "projects", claudeProjectDir(cwd), "memory");
  if (existsSync(memory))
    for (const name of readdirSync(memory).filter((n) => n.endsWith(".md")))
      copyText(join(memory, name), join(ctx, "claude", "memory", name));
  writeFileSync(
    join(ctx, "computer.md"),
    await describeComputer(opts.store, project, opts.computer),
  );

  const meta: SnapshotMeta = {
    version: 1,
    generation: Date.now(),
    takenAt: Date.now(),
    computer: opts.computer,
    rigVersion: VERSION,
    project: { id: project.id, name: project.name, source: opts.source },
    git: { branch, head, unpushed, wip, untracked },
    ackCloudExport: opts.ackCloudExport,
    settings: { idleMinutes: opts.idleMinutes },
    skipped,
  };
  writeFileSync(join(out, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  return meta;
}

function copySession(src: string, dest: string, skipped: string[]) {
  try {
    const st = statSync(src);
    if (st.size > MAX_SESSION)
      return void skipped.push(`${src.split("/").pop()} (session over 25 MB)`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, redactSecrets(readFileSync(src, "utf8")));
  } catch {}
}

/** Codex keeps sessions as sessions/YYYY/MM/DD/rollout-…-<id>.jsonl. Newest folders first. */
function findCodexSession(root: string, sid: string): string | null {
  const walk = (dir: string, depth: number): string | null => {
    let names: string[];
    try {
      names = readdirSync(dir).sort().reverse();
    } catch {
      return null;
    }
    for (const n of names) {
      const p = join(dir, n);
      if (depth < 3) {
        const hit = walk(p, depth + 1);
        if (hit) return hit;
      } else if (n.endsWith(".jsonl") && n.includes(sid)) return p;
    }
    return null;
  };
  return walk(root, 0);
}

let described: { at: number; key: string; text: string } | null = null;

/**
 * A plain description of this computer for the agents in the cloud: OS, hardware, tools and
 * versions, Rig's projects, the project's layout and environment variable names (not values).
 */
export async function describeComputer(store: Store, project: Project, computer: string) {
  const key = project.id;
  if (described && described.key === key && Date.now() - described.at < 6 * 3600_000)
    return described.text;
  const v = async (cmd: string, args = ["--version"]) => {
    const r = await run(cmd, args, { timeoutMs: 4000 });
    return r.code === 0 ? (r.stdout || r.stderr).trim().split("\n")[0]?.slice(0, 120) : null;
  };
  const tools: [string, string, string[]?][] = [
    ["git", "git"],
    ["node", "node"],
    ["npm", "npm"],
    ["bun", "bun"],
    ["pnpm", "pnpm"],
    ["yarn", "yarn"],
    ["deno", "deno"],
    ["python3", "python3"],
    ["pip3", "pip3"],
    ["uv", "uv"],
    ["go", "go", ["version"]],
    ["rustc", "rustc"],
    ["cargo", "cargo"],
    ["java", "java", ["-version"]],
    ["ruby", "ruby"],
    ["php", "php"],
    ["docker", "docker"],
    ["kubectl", "kubectl", ["version", "--client"]],
    ["terraform", "terraform"],
    ["gh", "gh"],
    ["glab", "glab"],
    ["brew", "brew"],
    ["xcodebuild", "xcodebuild", ["-version"]],
    ["swift", "swift"],
    ["claude", "claude"],
    ["codex", "codex"],
    ["gemini", "gemini"],
    ["cursor-agent", "cursor-agent"],
    ["opencode", "opencode"],
  ];
  const versions = await Promise.all(tools.map(async ([n, c, a]) => [n, await v(c, a)] as const));
  const brew =
    platform() === "darwin"
      ? (await run("brew", ["list", "--versions"], { timeoutMs: 8000 })).stdout
          .trim()
          .split("\n")
          .filter(Boolean)
          .slice(0, 400)
      : [];
  const files = ((await gitOut(project.path, ["ls-files"])) ?? "").split("\n").filter(Boolean);
  const dirs = new Map<string, number>();
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 1; i <= Math.min(2, parts.length - 1); i++) {
      const d = parts.slice(0, i).join("/");
      dirs.set(d, (dirs.get(d) ?? 0) + 1);
    }
  }
  const remotes = ((await gitOut(project.path, ["remote", "-v"])) ?? "")
    .split("\n")
    .filter((l) => l.endsWith("(fetch)"))
    .map((l) => l.replace(/\s+\(fetch\)$/, ""));
  const envNames = Object.keys(process.env)
    .filter((k) => /^[A-Z][A-Z0-9_]*$/.test(k))
    .sort();
  const home = homedir();
  const cpu = cpus();
  const lines = [
    `# ${computer}`,
    "",
    `Snapshot taken ${new Date().toISOString()} by Rig ${VERSION}. This describes the user's own computer, not the cloud computer you're running in.`,
    "",
    "## System",
    `- OS: ${type()} ${release()} (${platform()}, ${process.arch})`,
    `- CPU: ${cpu[0]?.model ?? "unknown"} × ${cpu.length}`,
    `- Memory: ${Math.round(totalmem() / 1e9)} GB`,
    `- Host name: ${hostname()}`,
    `- Home folder: ${home}`,
    `- Shell: ${process.env.SHELL ?? "unknown"}`,
    "",
    "## Tools and versions",
    ...versions.map(([n, ver]) => `- ${n}: ${ver ?? "not installed"}`),
    ...(brew.length ? ["", "## Homebrew packages", ...brew.map((b) => `- ${b}`)] : []),
    "",
    "## Rig projects on this computer",
    ...store.listProjects().map((p) => `- ${p.name}: ${p.path}`),
    "",
    `## This project: ${project.name}`,
    `- Folder: ${project.path}`,
    ...remotes.map((r) => `- Remote ${r}`),
    `- ${files.length} tracked files. Folders (tracked files in each):`,
    ...[...dirs.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(0, 300)
      .map(([d, n]) => `  - ${d}/ (${n})`),
    "",
    "## Environment variables set for Rig (names only)",
    envNames.join(", "),
    "",
  ];
  const text = lines.join("\n");
  described = { at: Date.now(), key, text };
  return text;
}

/** Hash of a folder's files (names and contents), to skip uploads when nothing changed. */
export function folderHash(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      if (n === ".git") continue;
      const p = join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (n !== "meta.json") h.update(relative(dir, p)).update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
}
