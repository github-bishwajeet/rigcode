/**
 * Rig running as the cloud computer (RIG_CLOUD=1, inside a GitHub Codespace). One cloud computer
 * stands in for the user's computer with every project on it. It:
 *
 * - reads the list of projects the computer left (the `index` branch of the private rig-cloud
 *   repo), and checks each one out under /workspaces/projects with the same project id, so the
 *   phone sees the same projects and threads as on the computer;
 * - takes in each project's newest snapshot: checks out its branch and commit, applies the
 *   uncommitted changes and untracked files, imports its threads and agent sessions, and writes
 *   the agents' notes (where they are, the computer's description, the user's own CLAUDE.md /
 *   AGENTS.md / GEMINI.md and Claude's memory);
 * - takes in the agents' sign-ins from the computer and hands refreshed ones back (signins.ts);
 * - after each finished turn, sends its work back: changed files as a git bundle and the threads,
 *   on the project's cloud/<key> branch of rig-cloud (nothing is pushed to the project's own repo);
 * - stops its own codespace when no agent has worked and no phone has been connected for a
 *   while (GitHub's idle timer doesn't see background work, so Rig decides).
 *
 * A project's newer snapshot is only taken in once the computer has taken in the cloud's last
 * export of it, so the cloud never throws away work the computer hasn't seen.
 */
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CloudStatus, ServerMessage, Thread, ThreadEvent } from "@rigcode/contracts";
import { VERSION } from "../config.js";
import type { RelayConfig } from "../pairing.js";
import type { Store } from "../store.js";
import {
  exportBranch,
  INDEX_BRANCH,
  SIGNINS_FROM_CLOUD,
  SIGNINS_FROM_COMPUTER,
  snapshotBranch,
} from "./branches.js";
import { ghApi, git, gitOk, run } from "./gh.js";
import type { CloudExportMeta } from "./manager.js";
import { pullFolder, pushFolder } from "./repo-folder.js";
import { importSessionFiles } from "./sessions.js";
import {
  applySignIns,
  bundleHash,
  openBundle,
  readSignIns,
  type SignInBundle,
  sealBundle,
} from "./signins.js";
import {
  type CodeSource,
  claudeProjectDir,
  redactSecrets,
  type SnapshotMeta,
  type ThreadsFile,
} from "./snapshot.js";
import { agentNote, CLOUD_HOME, PROJECTS_DIR } from "./templates.js";

export type CloudConfig = {
  v: 2;
  /** The gh account that owns rig-cloud and the codespace. */
  account: string;
  /** A gh token for each account the computer is signed in to (projects can be on any). */
  tokens: Record<string, string>;
  /** `<account>/rig-cloud`. */
  snapshotRepo: string;
  computerName: string;
  rigVersion: string;
  relay: RelayConfig;
  /** Encrypts the agents' sign-ins on their way through rig-cloud. */
  signInKey: string;
};

/** One project in the computer's list (index branch, projects.json). */
export type IndexEntry = { id: string; name: string; key: string };

type ProjectState = {
  appliedGeneration: number;
  /** Commit with the snapshot's files: what the cloud's work is compared against. */
  base: string | null;
  /** The computer's own commit the snapshot started from (the bundle's prerequisite). */
  start: string | null;
  branch: string | null;
  /** Per thread: the last seq it came with. */
  fromSeq: Record<string, number>;
  exportedId: string | null;
  /** What the last export had: its files (git tree) and each thread's last seq. */
  sentTree?: string | null;
  sentSeq?: Record<string, number>;
  /** Threads whose agent can't resume here (no session file): they get the conversation so far. */
  carry: string[];
};

const log = (m: string) => console.log(`[rig:cloud] ${m}`);

export const isCloud = () => process.env.RIG_CLOUD === "1";

export function loadCloudConfig(): CloudConfig | null {
  const file = process.env.RIG_CLOUD_CONFIG ?? join(CLOUD_HOME, "config.json");
  try {
    const c = JSON.parse(readFileSync(file, "utf8")) as CloudConfig;
    // A per-project cloud computer from before 0.6.87: the computer replaces it.
    return c.v === 2 ? c : null;
  } catch {
    return null;
  }
}

/** Before the server starts: the relay keys the computer made for this cloud computer. */
export function writeCloudPairing(cfg: CloudConfig, dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "pairing.json");
  let token = randomBytes(18).toString("base64url");
  try {
    token = (JSON.parse(readFileSync(file, "utf8")) as { token?: string }).token ?? token;
  } catch {}
  writeFileSync(
    file,
    `${JSON.stringify({ enabled: true, token, relay: { ...cfg.relay, enabled: true, keepAwake: false } }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

export class CloudRuntime {
  private projects = new Map<string, CloudProject>();
  private turns = 0;
  private clients = 0;
  private idleSince = Date.now();
  private busy: Promise<unknown> = Promise.resolve();
  private exportTimer: NodeJS.Timeout | undefined;
  private stopping = false;
  private idleMinutes = 15;
  private sentSignIns: string | null = null;
  /** Agents' logins changed here: Rig checks their sign-in again. */
  onSignIns: () => void = () => {};

  constructor(
    private cfg: CloudConfig,
    private store: Store,
    private broadcast: (msg: ServerMessage) => void,
    private home = homedir(),
  ) {
    mkdirSync(join(CLOUD_HOME, "state"), { recursive: true });
  }

  private get token() {
    return this.cfg.tokens[this.cfg.account] ?? Object.values(this.cfg.tokens)[0] ?? "";
  }

  /** One thing at a time: snapshots, exports and stopping never overlap. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.busy.then(fn, fn);
    this.busy = next.catch(() => {});
    return next;
  }

  start() {
    const tick = setInterval(() => void this.tick(), 30_000);
    tick.unref?.();
    const pull = setInterval(
      () => void this.takeSnapshots().catch((e) => log(`snapshot: ${(e as Error).message}`)),
      2 * 60_000,
    );
    pull.unref?.();
  }

  status(): CloudStatus {
    return {
      ghInstalled: true,
      accounts: [],
      settings: { idleMinutes: this.idleMinutes, autoSwitch: false, autoSetup: false },
      computer: null,
      projects: [],
      isCloud: true,
      progress: null,
      error: null,
      phonePaired: false,
    };
  }

  // ---------- Activity ----------

  noteTurns(n: number) {
    const was = this.turns;
    this.turns = n;
    if (n === 0) this.idleSince = Date.now();
    // A turn just finished: send the work back soon (a follow-up message may come first).
    if (was > 0 && n === 0) {
      clearTimeout(this.exportTimer);
      this.exportTimer = setTimeout(
        () => void this.exportWork().catch((e) => log(`export: ${(e as Error).message}`)),
        20_000,
      );
    }
  }

  noteClients(n: number) {
    this.clients = n;
    if (n === 0) this.idleSince = Date.now();
  }

  private async tick() {
    if (this.stopping || this.turns > 0 || this.clients > 0) return;
    if (Date.now() - this.idleSince < this.idleMinutes * 60_000) return;
    this.stopping = true;
    try {
      await this.exportWork();
    } catch (e) {
      log(`export before stop: ${(e as Error).message}`);
    }
    log(`idle for ${this.idleMinutes} min: stopping the codespace`);
    const name = codespaceName();
    if (!name) return log("no CODESPACE_NAME: can't stop myself");
    try {
      await ghApi({ token: this.token }, "POST", `/user/codespaces/${name}/stop`);
    } catch (e) {
      this.stopping = false;
      log(`stop failed: ${(e as Error).message}`);
    }
  }

  // ---------- Snapshots in ----------

  /** The computer's project list, then each project's newest snapshot, then the sign-ins. */
  takeSnapshots(): Promise<void> {
    return this.serial(async () => {
      await this.syncSignIns().catch((e) => log(`sign-ins: ${(e as Error).message}`));
      const dir = join(CLOUD_HOME, "index");
      const commit = await pullFolder(this.token, this.cfg.snapshotRepo, INDEX_BRANCH, dir);
      if (!commit) return;
      const index = JSON.parse(readFileSync(join(dir, "projects.json"), "utf8")) as {
        projects: IndexEntry[];
        idleMinutes?: number;
      };
      this.idleMinutes = index.idleMinutes ?? this.idleMinutes;
      if (existsSync(join(dir, "computer.md")))
        copyFileSync(join(dir, "computer.md"), join(CLOUD_HOME, "computer.md"));
      for (const entry of index.projects) {
        let p = this.projects.get(entry.id);
        if (!p) {
          p = new CloudProject(entry, this.cfg, this.store, this.broadcast, this.home);
          this.projects.set(entry.id, p);
        }
        if (this.turns > 0) continue;
        try {
          const upgradeTo = await p.takeSnapshot();
          if (upgradeTo) this.upgrade(upgradeTo);
        } catch (e) {
          log(`${entry.name}: ${(e as Error).message}`);
        }
      }
      this.writeNotes();
    });
  }

  /** The user's own instructions for each agent, and what this place is. */
  private writeNotes() {
    const note = agentNote(this.cfg.computerName);
    const any = [...this.projects.values()].find((p) => p.contextDir());
    const mine = (rel: string) => {
      const dir = any?.contextDir();
      try {
        return dir ? readFileSync(join(dir, rel), "utf8") : "";
      } catch {
        return "";
      }
    };
    const write = (dest: string, own: string) => {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(
        dest,
        own ? `${note}\n---\n\n# The user's own instructions from their computer\n\n${own}` : note,
      );
    };
    write(join(this.home, ".claude", "CLAUDE.md"), mine("claude/CLAUDE.md"));
    write(join(this.home, ".codex", "AGENTS.md"), mine("codex/AGENTS.md"));
    write(join(this.home, ".gemini", "GEMINI.md"), mine("gemini/GEMINI.md"));
  }

  /** For agents that can't resume: the conversation so far, once, ahead of the next message. */
  promptPrefix(thread: Thread): string | null {
    return this.projects.get(thread.projectId)?.promptPrefix(thread) ?? null;
  }

  // ---------- Sign-ins ----------

  /** Takes in the computer's newer logins, then sends this side's back if any changed. */
  async syncSignIns() {
    const inDir = join(CLOUD_HOME, "signins-in");
    const outDir = join(CLOUD_HOME, "signins-out");
    const before = await readSignIns({ platform: "linux", home: this.home, from: "cloud" });
    const got = await pullFolder(this.token, this.cfg.snapshotRepo, SIGNINS_FROM_COMPUTER, inDir);
    const blob = got && existsSync(join(inDir, "signins.bin"));
    const incoming = blob
      ? openBundle(readFileSync(join(inDir, "signins.bin")), this.cfg.signInKey)
      : null;
    if (incoming?.gh) this.takeTokens(incoming.gh);
    if (incoming) {
      const changed = await applySignIns({
        incoming,
        mine: before.bundle,
        platform: "linux",
        home: this.home,
      });
      if (changed.length) {
        log(`signed in from the computer: ${changed.join(", ")}`);
        this.onSignIns();
      }
    }
    const now = (await readSignIns({ platform: "linux", home: this.home, from: "cloud" })).bundle;
    await this.sendSignIns(now, outDir);
  }

  /** The computer's gh tokens (an account added or signed in again there). */
  private takeTokens(tokens: Record<string, string>) {
    const next = { ...this.cfg.tokens, ...tokens };
    if (JSON.stringify(next) === JSON.stringify(this.cfg.tokens)) return;
    this.cfg.tokens = next;
    const file = process.env.RIG_CLOUD_CONFIG ?? join(CLOUD_HOME, "config.json");
    try {
      const cfg = JSON.parse(readFileSync(file, "utf8")) as CloudConfig;
      cfg.tokens = next;
      writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
    } catch {}
  }

  private async sendSignIns(b: SignInBundle, dir: string) {
    const hash = bundleHash(b);
    if (hash === this.sentSignIns) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "signins.bin"), sealBundle(b, this.cfg.signInKey));
    await pushFolder(
      this.token,
      this.cfg.snapshotRepo,
      dir,
      SIGNINS_FROM_CLOUD,
      "Sign-ins (encrypted)",
      hash,
    );
    this.sentSignIns = hash;
  }

  // ---------- Work out ----------

  exportWork(): Promise<void> {
    return this.serial(async () => {
      for (const p of this.projects.values())
        await p.exportWork().catch((e) => log(`${p.name}: export: ${(e as Error).message}`));
      // A login refreshed during the turn goes back too.
      await this.syncSignIns().catch((e) => log(`sign-ins: ${(e as Error).message}`));
    });
  }

  /** The computer runs a newer Rig: restart into it once nothing is running. */
  private upgrade(version: string) {
    if (!newer(version, VERSION)) return;
    const file = process.env.RIG_CLOUD_CONFIG ?? join(CLOUD_HOME, "config.json");
    try {
      const cfg = JSON.parse(readFileSync(file, "utf8")) as CloudConfig;
      if (cfg.rigVersion === version) return;
      cfg.rigVersion = version;
      writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
    } catch {
      return;
    }
    const wait = setInterval(() => {
      if (this.turns > 0 || this.clients > 0) return;
      clearInterval(wait);
      log(`restarting into Rig ${version}`);
      process.exit(75);
    }, 30_000);
    wait.unref?.();
  }
}

/** One project on the cloud computer: its checkout, its snapshots in and its work out. */
class CloudProject {
  readonly repoDir: string;
  readonly id: string;
  readonly name: string;
  private readonly key: string;
  private state: ProjectState;
  private source: CodeSource | null = null;

  constructor(
    entry: IndexEntry,
    private cfg: CloudConfig,
    private store: Store,
    private broadcast: (msg: ServerMessage) => void,
    private home: string,
  ) {
    this.id = entry.id;
    this.name = entry.name;
    this.key = entry.key;
    this.repoDir = join(PROJECTS_DIR, entry.key);
    this.state = this.readState();
  }

  private statePath = () => join(CLOUD_HOME, "state", `${this.key}.json`);
  private snapshotDir = () => join(CLOUD_HOME, "snapshots", this.key);

  contextDir(): string | null {
    const d = join(this.snapshotDir(), "context");
    return existsSync(d) ? d : null;
  }

  private readState(): ProjectState {
    const empty: ProjectState = {
      appliedGeneration: 0,
      base: null,
      start: null,
      branch: null,
      fromSeq: {},
      exportedId: null,
      carry: [],
    };
    try {
      return { ...empty, ...JSON.parse(readFileSync(this.statePath(), "utf8")) };
    } catch {
      return empty;
    }
  }

  private saveState() {
    writeFileSync(this.statePath(), `${JSON.stringify(this.state, null, 2)}\n`);
  }

  private get token() {
    return this.cfg.tokens[this.cfg.account] ?? Object.values(this.cfg.tokens)[0] ?? "";
  }

  /** The token for the project's code: its GitHub account's, or rig-cloud's. */
  private codeToken() {
    const s = this.source;
    if (s?.kind === "github") return this.cfg.tokens[s.account] ?? this.token;
    return this.token;
  }

  private codeUrl() {
    const s = this.source;
    return s?.kind === "github"
      ? `https://github.com/${s.owner}/${s.repo}.git`
      : `https://github.com/${this.cfg.snapshotRepo}.git`;
  }

  /** The project in Rig's list, with the computer's id. */
  private ensureProject() {
    const have = this.store.getProject(this.id);
    if (have) {
      if (have.name !== this.name) this.store.renameProject(this.id, this.name);
      return;
    }
    this.store.addProject(this.name, this.repoDir, this.id);
    const p = this.store.getProject(this.id);
    if (p) this.broadcast({ type: "project.upserted", project: p });
  }

  /**
   * Downloads the snapshot and takes it in when it's newer and safe to. Returns the computer's
   * Rig version when it's a different one.
   */
  async takeSnapshot(): Promise<string | null> {
    const dir = this.snapshotDir();
    const commit = await pullFolder(
      this.token,
      this.cfg.snapshotRepo,
      snapshotBranch(this.key),
      dir,
    );
    if (!commit) return null;
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as SnapshotMeta;
    this.source = meta.project.source;
    if (meta.generation <= this.state.appliedGeneration) return meta.rigVersion;
    if (this.state.exportedId && meta.ackCloudExport !== this.state.exportedId) {
      log(`${this.name}: newer snapshot waits until the computer has taken in the cloud's work`);
      return meta.rigVersion;
    }
    this.ensureProject();
    // Work here the computer hasn't seen: send it first, take the snapshot after its ack.
    if (await this.hasUnsentWork()) {
      log(`${this.name}: sending the cloud's work back before taking in a newer snapshot`);
      await this.exportWork();
      return meta.rigVersion;
    }
    await this.applyFiles(dir, meta);
    this.applyThreads(dir);
    importSessionFiles(join(dir, "sessions"), this.repoDir, this.home);
    const memory = join(dir, "context", "claude", "memory");
    if (existsSync(memory))
      copyTree(
        memory,
        join(this.home, ".claude", "projects", claudeProjectDir(this.repoDir), "memory"),
      );
    this.state.appliedGeneration = meta.generation;
    this.state.exportedId = null;
    this.state.sentTree = null;
    this.state.sentSeq = {};
    this.saveState();
    log(
      `${this.name}: took in the snapshot from ${meta.computer} (${new Date(meta.takenAt).toISOString()})`,
    );
    return meta.rigVersion;
  }

  private async applyFiles(dir: string, meta: SnapshotMeta) {
    const cwd = this.repoDir;
    mkdirSync(cwd, { recursive: true });
    if (!existsSync(join(cwd, ".git"))) await gitOk(null, ["init", "-q"], cwd);
    const src = meta.project.source;
    const refspec =
      src.kind === "github"
        ? "+refs/heads/*:refs/remotes/origin/*"
        : `+refs/heads/${src.branch}:refs/remotes/origin/${meta.git.branch ?? "main"}`;
    const f = await git(
      this.codeToken(),
      ["fetch", "--quiet", "--prune", this.codeUrl(), refspec],
      cwd,
      600_000,
    );
    if (f.code !== 0)
      throw new Error(`couldn't fetch the code: ${f.stderr.trim().split("\n").pop()}`);
    let head = meta.git.head;
    const bundle = join(dir, "git", "unpushed.bundle");
    if (existsSync(bundle))
      await git(null, ["fetch", "--quiet", bundle, "HEAD:refs/rig/unpushed"], cwd, 120_000);
    if (!head || (await git(null, ["cat-file", "-e", `${head}^{commit}`], cwd)).code !== 0) {
      log(`${this.name}: commit ${head} isn't here; starting from the branch on GitHub`);
      const refs = (
        await gitOk(null, ["for-each-ref", "--format=%(refname)", "refs/remotes/origin/"], cwd)
      )
        .split("\n")
        .filter(Boolean);
      const pick =
        refs.find((r) => r === `refs/remotes/origin/${meta.git.branch}`) ??
        refs.find((r) => /\/(main|master)$/.test(r)) ??
        refs[0];
      head = pick ? (await gitOk(null, ["rev-parse", pick], cwd)).trim() : null;
    }
    if (!head) throw new Error("No commit to start from");
    const branch = meta.git.branch ?? "rig-cloud-work";
    await gitOk(null, ["checkout", "-q", "-f", "-B", branch, head], cwd);
    await gitOk(null, ["clean", "-fdq"], cwd);
    const patch = join(dir, "git", "wip.patch");
    if (existsSync(patch)) {
      const r = await run("git", ["apply", "--binary", "--whitespace=nowarn", patch], { cwd });
      if (r.code !== 0) {
        const r3 = await run("git", ["apply", "--binary", "--3way", "--whitespace=nowarn", patch], {
          cwd,
        });
        if (r3.code !== 0)
          log(`${this.name}: some uncommitted changes didn't apply: ${r3.stderr.trim()}`);
      }
      // --3way may stage; the computer had them as plain working-tree changes.
      await git(null, ["reset", "-q"], cwd);
    }
    const untracked = join(dir, "git", "untracked");
    if (existsSync(untracked)) copyTree(untracked, cwd);
    this.state.start = head;
    this.state.base = await this.commitTree(head, "Snapshot of the computer's work in progress");
    this.state.branch = branch;
    await gitOk(null, ["update-ref", "refs/rig/base", this.state.base], cwd);
  }

  private async treeOf(commit: string): Promise<string> {
    return (
      await run("git", ["rev-parse", `${commit}^{tree}`], { cwd: this.repoDir })
    ).stdout.trim();
  }

  private indexEnv() {
    return { GIT_INDEX_FILE: join(CLOUD_HOME, "state", `${this.key}.index`) };
  }

  /** The working tree's files as a git tree (ignored files left out), via a scratch index. */
  private async workTree(parent: string): Promise<string> {
    const cwd = this.repoDir;
    const env = this.indexEnv();
    await run("git", ["read-tree", parent], { cwd, env });
    const add = await run("git", ["add", "-A", "."], { cwd, env });
    if (add.code !== 0) throw new Error(`git add: ${add.stderr.trim()}`);
    return (await run("git", ["write-tree"], { cwd, env })).stdout.trim();
  }

  /** A commit of the working tree on top of `parent`, without touching HEAD or the index. */
  private async commitTree(parent: string, message: string): Promise<string> {
    const cwd = this.repoDir;
    const env = {
      ...this.indexEnv(),
      GIT_AUTHOR_NAME: "Rig cloud computer",
      GIT_AUTHOR_EMAIL: "rig@users.noreply.github.com",
      GIT_COMMITTER_NAME: "Rig cloud computer",
      GIT_COMMITTER_EMAIL: "rig@users.noreply.github.com",
    };
    const tree = await this.workTree(parent);
    const parentTree = await this.treeOf(parent);
    if (tree === parentTree) return parent;
    const c = await run("git", ["commit-tree", tree, "-p", parent, "-m", message], { cwd, env });
    if (c.code !== 0) throw new Error(`git commit-tree: ${c.stderr.trim()}`);
    return c.stdout.trim();
  }

  private applyThreads(dir: string) {
    const file = JSON.parse(readFileSync(join(dir, "threads.json"), "utf8")) as ThreadsFile;
    const sessions = new Set(
      ["claude", "codex"].flatMap((p) => {
        const d = join(dir, "sessions", p);
        return existsSync(d) ? readdirSync(d) : [];
      }),
    );
    const carry = new Set(this.state.carry);
    for (const { thread, events } of file.threads) {
      const resumable =
        thread.sessionId !== null &&
        [...sessions].some((n) => n.includes(thread.sessionId as string)) &&
        (thread.provider === "claude" || thread.provider === "codex");
      if (!resumable && events.some((e) => e.type === "assistant.text")) carry.add(thread.id);
      this.store.importThread(
        { ...thread, worktree: null, sessionId: resumable ? thread.sessionId : null },
        this.id,
        events,
      );
      this.state.fromSeq[thread.id] = Math.max(thread.lastSeq, ...events.map((e) => e.seq));
      const t = this.store.getThread(thread.id);
      if (t) this.broadcast({ type: "thread.upserted", thread: t });
    }
    this.state.carry = [...carry];
  }

  promptPrefix(thread: Thread): string | null {
    if (!this.state.carry.includes(thread.id)) return null;
    this.state.carry = this.state.carry.filter((id) => id !== thread.id);
    this.saveState();
    const events = this.store.eventsAfter(thread.id, 0);
    const lines: string[] = [];
    for (const e of events) {
      if (e.type === "user.message") lines.push(`User: ${e.text}`);
      else if (e.type === "assistant.text") lines.push(`You: ${e.text}`);
    }
    let text = lines.join("\n\n");
    if (text.length > 12_000) text = `…${text.slice(-12_000)}`;
    if (!text) return null;
    return `(This conversation started on the user's computer. What was said so far:)\n\n${text}\n\n(Now the user's new message:)\n\n`;
  }

  /** Changed files or thread messages since the last snapshot or export. */
  private async hasUnsentWork(): Promise<boolean> {
    if (!this.state.base || !existsSync(join(this.repoDir, ".git"))) return false;
    const tree = await this.workTree(this.state.base);
    const was = this.state.sentTree ?? (await this.treeOf(this.state.base));
    if (tree !== was) return true;
    const sent = this.state.sentSeq ?? {};
    return this.store
      .listThreads()
      .some(
        (t) => t.projectId === this.id && t.lastSeq > (sent[t.id] ?? this.state.fromSeq[t.id] ?? 0),
      );
  }

  async exportWork(): Promise<boolean> {
    if (!this.state.base || !this.state.branch || !this.state.start) return false;
    if (!(await this.hasUnsentWork())) return false;
    const cwd = this.repoDir;
    const head = await this.commitTree(this.state.base, "Work done in Rig's cloud computer");
    const threads = this.store.listThreads().filter((t) => t.projectId === this.id);
    const changed = threads.filter((t) => t.lastSeq > (this.state.fromSeq[t.id] ?? 0));
    const out = join(CLOUD_HOME, "export", this.key);
    for (const n of existsSync(out) ? readdirSync(out) : [])
      if (n !== ".git") rmSync(join(out, n), { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    // The work as a bundle on top of the computer's own commit: private, and small.
    // The bundle holds the snapshot commit too (the computer doesn't have it); the files that
    // count are the ones the cloud changed after it.
    let files: string[] = [];
    if (head !== this.state.base) {
      await gitOk(null, ["update-ref", "refs/rig/away", head], cwd);
      const b = await run(
        "git",
        ["bundle", "create", join(out, "work.bundle"), "refs/rig/away", "--not", this.state.start],
        { cwd, timeoutMs: 120_000 },
      );
      if (b.code !== 0) throw new Error(`git bundle: ${b.stderr.trim()}`);
      files = (await gitOk(null, ["diff", "--name-only", this.state.base, head], cwd))
        .split("\n")
        .filter(Boolean);
    }
    const file: ThreadsFile = { threads: [] };
    for (const t of changed) {
      const from = this.state.fromSeq[t.id] ?? 0;
      file.threads.push({ thread: t, events: this.store.eventsAfter(t.id, from) as ThreadEvent[] });
      if (!t.sessionId) continue;
      if (t.provider === "claude") {
        const src = join(
          this.home,
          ".claude",
          "projects",
          claudeProjectDir(cwd),
          `${t.sessionId}.jsonl`,
        );
        copyRedacted(src, join(out, "sessions", "claude", basename(src)));
      } else if (t.provider === "codex") {
        const src = findFile(join(this.home, ".codex", "sessions"), t.sessionId);
        if (src) copyRedacted(src, join(out, "sessions", "codex", basename(src)));
      }
    }
    writeFileSync(join(out, "threads.json"), redactSecrets(JSON.stringify(file)));
    const meta: CloudExportMeta = {
      exportId: `${Date.now()}`,
      at: Date.now(),
      branch: "refs/rig/away",
      base: this.state.base,
      head,
      files,
      fromSeq: this.state.fromSeq,
      threadsChanged: changed.map((t) => t.id),
      snapshotGeneration: this.state.appliedGeneration,
      bundle: files.length > 0,
    };
    writeFileSync(join(out, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
    await pushFolder(
      this.token,
      this.cfg.snapshotRepo,
      out,
      exportBranch(this.key),
      "Work from Rig's cloud computer",
      meta.exportId,
    );
    this.state.exportedId = meta.exportId;
    this.state.sentTree = await this.treeOf(head);
    this.state.sentSeq = Object.fromEntries(threads.map((t) => [t.id, t.lastSeq]));
    this.saveState();
    log(`${this.name}: sent back ${files.length} changed files and ${changed.length} threads`);
    return true;
  }
}

function codespaceName(): string | null {
  if (process.env.CODESPACE_NAME) return process.env.CODESPACE_NAME;
  try {
    const env = readFileSync("/workspaces/.codespaces/shared/.env", "utf8");
    return /^CODESPACE_NAME=(.+)$/m.exec(env)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function newer(a: string, b: string) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

function copyTree(src: string, dest: string) {
  for (const n of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, n.name);
    const d = join(dest, n.name);
    if (n.isDirectory()) {
      mkdirSync(d, { recursive: true });
      copyTree(s, d);
    } else {
      mkdirSync(dirname(d), { recursive: true });
      writeFileSync(d, readFileSync(s));
    }
  }
}

function copyRedacted(src: string, dest: string) {
  try {
    const text = readFileSync(src, "utf8");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, redactSecrets(text));
  } catch {}
}

function findFile(root: string, part: string): string | null {
  if (!existsSync(root)) return null;
  for (const n of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, n.name);
    if (n.isDirectory()) {
      const hit = findFile(p, part);
      if (hit) return hit;
    } else if (n.name.includes(part) && n.name.endsWith(".jsonl")) return p;
  }
  return null;
}
