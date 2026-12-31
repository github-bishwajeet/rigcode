/**
 * This computer's side of its cloud computer: one GitHub Codespace, on the user's private
 * rig-cloud repo, that stands in for this computer with every project while it's off.
 *
 * - Sets the cloud computer up (by itself once a phone is paired, or from Settings), and
 *   removes it again.
 * - Keeps it current: the list of projects (`index` branch), each project's snapshot
 *   (`snapshot/<key>`), the code of projects that aren't on GitHub (`code/<key>`) and the agents'
 *   sign-ins, encrypted (`signins/computer`). Every 15 minutes, a few minutes after changes, and
 *   before sleep.
 * - Takes in the work the cloud did while this computer was away (`cloud/<key>`: threads, agent
 *   sessions and a git bundle of changed files) and refreshed sign-ins (`signins/cloud`).
 *
 * Before Rig 0.6.87 each project had its own codespace; those are taken in and replaced
 * (migrateLegacy). Records live in <data>/cloud.json; files are staged in <data>/cloud/.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type {
  CloudPhoneComputer,
  CloudProject,
  CloudSettings,
  CloudStatus,
  CloudWork,
  Project,
  ServerMessage,
  Thread,
} from "@rigcode/contracts";
import { findBinary } from "../agents/detect.js";
import { dataDir, VERSION } from "../config.js";
import { GitError } from "../git.js";
import { githubRemote } from "../github.js";
import { accountFor, listGitHubAccounts, tokenFor } from "../github-accounts.js";
import { newRelayConfig, type RelayConfig } from "../pairing.js";
import type { Store } from "../store.js";
import {
  codeBranch,
  exportBranch,
  INDEX_BRANCH,
  SIGNINS_FROM_CLOUD,
  SIGNINS_FROM_COMPUTER,
  snapshotBranch,
} from "./branches.js";
import {
  CLOUD_BRANCH,
  COMPUTER_BRANCH,
  createCodespace,
  DEVCONTAINER,
  deleteBranch,
  deleteCodespace,
  ensureCloudBranch,
  ensureSnapshotRepo,
  type Gh,
  getCodespace,
  ghCodespace,
  git,
  gitOk,
  run,
  SNAPSHOT_REPO,
  startCodespace,
  stopCodespace,
  waitAvailable,
} from "./gh.js";
import { deleteRemoteBranch, pullFolder, pushFolder } from "./repo-folder.js";
import type { CloudConfig, IndexEntry } from "./runtime.js";
import { importSessionFiles } from "./sessions.js";
import {
  applySignIns,
  bundleHash,
  newSignInKey,
  openBundle,
  readSignIns,
  type SignInBundle,
  sealBundle,
  signedInNames,
} from "./signins.js";
import { buildSnapshot, type CodeSource, describeComputer, type ThreadsFile } from "./snapshot.js";
import {
  CLOUD_HOME,
  CLOUD_README,
  devcontainerJson,
  featureInstall,
  featureJson,
  startSh,
} from "./templates.js";

const SYNC_EVERY_MS = 15 * 60_000;
const SYNC_AFTER_CHANGE_MS = 3 * 60_000;
const CHECK_CLOUD_EVERY_MS = 10 * 60_000;
/** GitHub's own idle stop, a safety net: Rig stops the codespace itself well before. */
const GITHUB_IDLE_MINUTES = 240;
/** A failed automatic setup is tried again this much later. */
const AUTO_RETRY_MS = 60 * 60_000;

type ComputerRecord = {
  account: string;
  codespace: string;
  relay: RelayConfig;
  setupAt: number;
  signInKey: string;
};

type ProjectRecord = {
  key: string;
  lastSyncAt: number | null;
  lastSyncError: string | null;
  /** Cloud export this computer has taken in. */
  importedExport: string | null;
  pendingWork: CloudWork | null;
  /** Work left by a per-project codespace (before 0.6.87) is on this repo's branch. */
  legacyRepo?: { owner: string; repo: string; account: string };
  /** Commit last pushed to rig-cloud for a project that isn't on GitHub. */
  codePushed?: string | null;
};

/** A per-project cloud computer from before Rig 0.6.87. */
type LegacyRecord = {
  projectId: string;
  owner: string;
  repo: string;
  account: string;
  codespace: string;
  importedExport: string | null;
  pendingWork: CloudWork | null;
};

type CloudFile = {
  v: 2;
  settings: CloudSettings;
  computer: ComputerRecord | null;
  projects: Record<string, ProjectRecord>;
  /** Last time a phone asked for the cloud computer: one is paired. */
  phoneSeenAt: number | null;
  /** Keychain items the user wouldn't let Rig read; it doesn't ask again. */
  keychainDenied: string[];
  legacy: Record<string, LegacyRecord>;
};

/** What the cloud leaves for this computer (cloud/<key> branch, meta.json). */
export type CloudExportMeta = {
  exportId: string;
  at: number;
  /** The work's ref: inside work.bundle (0.6.87 and later), else a branch of the project repo. */
  branch: string;
  base: string;
  head: string;
  files: string[];
  /** Per thread: the last seq it had from this computer's snapshot. */
  fromSeq: Record<string, number>;
  threadsChanged: string[];
  snapshotGeneration: number;
  bundle?: boolean;
};

/** Key of a per-project codespace (before 0.6.87). */
const legacyKey = (owner: string, repo: string) => `${owner}__${repo}`.toLowerCase();

/** A project's folder name in the cloud: readable, and unique by its id. */
export const projectKey = (p: Pick<Project, "id" | "name">) =>
  `${
    p.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "project"
  }-${p.id
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 8)
    .toLowerCase()}`;

const DEFAULT_SETTINGS: CloudSettings = { idleMinutes: 15, autoSwitch: true, autoSetup: true };

export class CloudManager {
  private file: CloudFile;
  private progress: string | null = null;
  private error: string | null = null;
  private state: { at: number; state: string | null; webUrl: string | null } | null = null;
  private syncing = new Map<string, Promise<void>>();
  private changeTimers = new Map<string, NodeJS.Timeout>();
  private timers: NodeJS.Timeout[] = [];
  private unavailable: Record<string, string> = {};
  private lastSignIns: { names: string[]; problems: string[] } = { names: [], problems: [] };
  private sentSignIns: string | null = null;
  private autoTriedAt = 0;

  constructor(
    private store: Store,
    private broadcast: (msg: ServerMessage) => void,
    private computerName = hostname().replace(/\.local$/, ""),
  ) {
    this.file = this.read();
  }

  private path = () => join(dataDir(), "cloud.json");

  private read(): CloudFile {
    const empty = (): CloudFile => ({
      v: 2,
      settings: { ...DEFAULT_SETTINGS },
      computer: null,
      projects: {},
      phoneSeenAt: null,
      keychainDenied: [],
      legacy: {},
    });
    try {
      const raw = JSON.parse(readFileSync(this.path(), "utf8")) as Partial<CloudFile> & {
        projects?: Record<string, unknown>;
      };
      if (raw.v === 2)
        return { ...empty(), ...raw, settings: { ...DEFAULT_SETTINGS, ...raw.settings } };
      // Before 0.6.87: one codespace per project. Kept as legacy until it's taken in.
      const file = empty();
      file.settings = { ...DEFAULT_SETTINGS, ...raw.settings };
      for (const [id, r] of Object.entries(raw.projects ?? {})) {
        const l = r as unknown as LegacyRecord;
        if (l?.owner && l.repo) file.legacy[id] = { ...l, projectId: id };
      }
      return file;
    } catch {
      return empty();
    }
  }

  private save() {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(this.path(), `${JSON.stringify(this.file, null, 2)}\n`, { mode: 0o600 });
  }

  /** Timers for syncing and checking on the cloud's work. */
  start() {
    const every = setInterval(() => void this.syncAll("timer").catch(() => {}), SYNC_EVERY_MS);
    const check = setInterval(() => void this.checkAll().catch(() => {}), CHECK_CLOUD_EVERY_MS);
    every.unref?.();
    check.unref?.();
    this.timers.push(every, check);
    // Soon after start: take in work (and refreshed sign-ins) from while this computer was off.
    const first = setTimeout(() => {
      void (async () => {
        await this.migrateLegacy().catch((e) =>
          console.log(`[rig:cloud] migrate: ${(e as Error).message}`),
        );
        await this.checkAll().catch(() => {});
        this.maybeAutoSetup();
      })();
    }, 20_000);
    first.unref?.();
    this.timers.push(first);
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    for (const t of this.changeTimers.values()) clearTimeout(t);
  }

  /** A thread of the project changed: upload a fresh snapshot a few minutes later. */
  noteChange(projectId: string) {
    if (!this.file.computer || this.changeTimers.has(projectId)) return;
    const t = setTimeout(() => {
      this.changeTimers.delete(projectId);
      void this.sync(projectId)
        .then(() => this.pushIndex())
        .catch(() => {});
    }, SYNC_AFTER_CHANGE_MS);
    t.unref?.();
    this.changeTimers.set(projectId, t);
  }

  /** A phone asked for the cloud computer: one is paired, so set it up if that's on. */
  notePhone() {
    const first = !this.file.phoneSeenAt;
    this.file.phoneSeenAt = Date.now();
    if (first) this.save();
    this.maybeAutoSetup();
  }

  private maybeAutoSetup() {
    if (this.file.computer || this.progress || !this.file.settings.autoSetup) return;
    if (!this.file.phoneSeenAt || this.store.listProjects().length === 0) return;
    if (Date.now() - this.autoTriedAt < AUTO_RETRY_MS) return;
    this.autoTriedAt = Date.now();
    try {
      this.setup();
    } catch {}
  }

  private async gh(account: string): Promise<Gh> {
    const token = await tokenFor(account);
    if (!token) throw new GitError(`${account} isn't signed in to gh on this computer anymore.`);
    return { token };
  }

  private emit() {
    void this.status().then((status) => this.broadcast({ type: "cloud", status }));
  }

  private setProgress(text: string | null) {
    this.progress = text;
    this.emit();
  }

  // ---------- Status ----------

  async status(refresh = false): Promise<CloudStatus> {
    const accounts = await listGitHubAccounts(refresh);
    const c = this.file.computer;
    let computer: CloudStatus["computer"] = null;
    if (c) {
      let s = this.state;
      if (!c.codespace) s = { at: Date.now(), state: "Creating", webUrl: null };
      else if (refresh || !s || Date.now() - s.at > 20_000) {
        try {
          const cs = await getCodespace(await this.gh(c.account), c.codespace);
          s = { at: Date.now(), state: cs?.state ?? "Deleted", webUrl: cs?.web_url ?? null };
        } catch {
          s = { at: Date.now(), state: null, webUrl: s?.webUrl ?? null };
        }
        this.state = s;
      }
      computer = {
        account: c.account,
        codespace: c.codespace,
        state: s.state,
        webUrl: s.webUrl,
        setupAt: c.setupAt,
        signIns: this.lastSignIns.names,
        signInProblems: this.lastSignIns.problems,
      };
    }
    const projects: CloudProject[] = this.store.listProjects().map((p) => {
      const r = this.file.projects[p.id];
      return {
        projectId: p.id,
        lastSyncAt: r?.lastSyncAt ?? null,
        lastSyncError: r?.lastSyncError ?? null,
        pendingWork: r?.pendingWork ?? null,
        unavailable: this.unavailable[p.id] ?? null,
      };
    });
    return {
      ghInstalled: findBinary(["gh"]) !== null,
      accounts: accounts
        .filter((a) => a.ok)
        .map((a) => ({ login: a.login, codespaceScope: (a.scopes ?? []).includes("codespace") })),
      settings: this.file.settings,
      computer,
      projects,
      isCloud: false,
      progress: this.progress,
      error: this.error,
      phonePaired: this.file.phoneSeenAt !== null,
    };
  }

  setSettings(patch: Partial<CloudSettings>): CloudSettings {
    this.file.settings = { ...this.file.settings, ...patch };
    this.save();
    // The cloud reads the idle time from the index.
    void this.pushIndex().catch(() => {});
    if (patch.autoSetup) {
      this.autoTriedAt = 0;
      this.maybeAutoSetup();
    }
    this.emit();
    return this.file.settings;
  }

  // ---------- Setup ----------

  /** The gh account that will own the codespace: one with the codespace permission. */
  private async pickAccount(): Promise<string> {
    const accounts = (await listGitHubAccounts(true)).filter((a) => a.ok);
    if (!accounts.length) throw new GitError("Sign in to GitHub once with: gh auth login");
    const ok = accounts.filter((a) => (a.scopes ?? []).includes("codespace"));
    const pick = ok.find((a) => a.active) ?? ok[0];
    if (!pick) {
      const a = accounts.find((x) => x.active) ?? accounts[0];
      throw new GitError(
        `gh needs the codespace permission to make the cloud computer. Run: gh auth refresh -h github.com -s codespace${accounts.length > 1 && a ? ` (signed in as ${a.login}; switch with gh auth switch first to use another account)` : ""}`,
      );
    }
    return pick.login;
  }

  /** Starts setting the cloud computer up; progress arrives as `cloud` messages. */
  setup(): void {
    if (this.progress) return;
    if (this.file.computer) throw new GitError("The cloud computer is already set up.");
    this.error = null;
    this.setProgress("Checking your GitHub account…");
    void this.doSetup()
      .then(() => this.setProgress(null))
      .catch((e) => {
        this.error = (e as Error).message;
        this.setProgress(null);
      });
  }

  private async doSetup() {
    const account = await this.pickAccount();
    const gh = await this.gh(account);

    this.setProgress(`Making the private ${SNAPSHOT_REPO} repo…`);
    const repo = await ensureSnapshotRepo(gh, account);
    await ensureCloudBranch(
      gh,
      account,
      SNAPSHOT_REPO,
      repo.default_branch,
      {
        [DEVCONTAINER]: devcontainerJson(),
        ".devcontainer/rig-cloud/rig/devcontainer-feature.json": featureJson(),
        ".devcontainer/rig-cloud/rig/install.sh": featureInstall(),
        "README.md": CLOUD_README,
      },
      COMPUTER_BRANCH,
    );

    const record: ComputerRecord = {
      account,
      codespace: "",
      relay: newRelayConfig(true),
      setupAt: Date.now(),
      signInKey: newSignInKey(),
    };
    this.file.computer = record;
    this.save();
    try {
      this.setProgress("Uploading your projects' work in progress…");
      await this.syncAll("setup", true);

      this.setProgress("Creating the codespace…");
      const cs = await createCodespace(gh, account, SNAPSHOT_REPO, {
        idleMinutes: GITHUB_IDLE_MINUTES,
        ref: COMPUTER_BRANCH,
        displayName: "Rig cloud computer",
      });
      record.codespace = cs.name;
      this.save();

      this.setProgress("Waiting for the codespace to start…");
      await waitAvailable(gh, cs.name, (s) => this.setProgress(`Codespace: ${s}…`));

      this.setProgress("Installing Rig and the agents in the codespace…");
      await this.install(record, gh.token);
    } catch (e) {
      // Leave nothing half made behind.
      this.file.computer = null;
      this.save();
      if (record.codespace) await deleteCodespace(gh, record.codespace).catch(() => {});
      throw e;
    }
  }

  /**
   * gh tokens for the accounts the cloud computer needs: rig-cloud's owner, and the account each
   * project's GitHub repo is reached with (as in sourceOf). Other signed-in accounts stay here.
   */
  private async cloudTokens(): Promise<Record<string, string>> {
    const logins = new Set<string>();
    if (this.file.computer) logins.add(this.file.computer.account);
    for (const p of this.store.listProjects()) {
      if (!existsSync(p.path)) continue;
      const remote = await githubRemote(p.path).catch(() => null);
      const account = remote
        ? await accountFor(remote.repo.owner, remote.repo.repo).catch(() => null)
        : null;
      if (account) logins.add(account);
    }
    const out: Record<string, string> = {};
    for (const login of logins) {
      const t = await tokenFor(login);
      if (t) out[login] = t;
    }
    return out;
  }

  /** Copies the config and start script in, and starts Rig there now. */
  private async install(r: ComputerRecord, token: string) {
    const config: CloudConfig = {
      v: 2,
      account: r.account,
      tokens: { ...(await this.cloudTokens()), [r.account]: token },
      snapshotRepo: `${r.account}/${SNAPSHOT_REPO}`,
      computerName: this.computerName,
      rigVersion: VERSION,
      relay: r.relay,
      signInKey: r.signInKey,
    };
    const script = [
      `set -e`,
      // /workspaces may belong to root in this image: make Rig's folder the user's own.
      `mkdir -p ${CLOUD_HOME} 2>/dev/null || { sudo mkdir -p ${CLOUD_HOME} && sudo chown "$(id -u):$(id -g)" ${CLOUD_HOME}; }`,
      `mkdir -p /workspaces/projects 2>/dev/null || { sudo mkdir -p /workspaces/projects && sudo chown "$(id -u):$(id -g)" /workspaces/projects; }`,
      `mkdir -p ${CLOUD_HOME}/server`,
      `umask 077`,
      `cat > ${CLOUD_HOME}/config.json <<'RIGCFG'\n${JSON.stringify(config, null, 2)}\nRIGCFG`,
      `cat > ${CLOUD_HOME}/start.sh <<'RIGSTART'\n${startSh()}RIGSTART`,
      `chmod 700 ${CLOUD_HOME}/start.sh`,
      `chmod 600 ${CLOUD_HOME}/config.json`,
    ].join("\n");
    // Right after it's Available the codespace's ssh can still be coming up: retry a while.
    let put = await ghCodespace(token, ["ssh", "-c", r.codespace, "--", "bash -s"], {
      input: `${script}\n`,
      timeoutMs: 180_000,
    });
    for (
      let i = 0;
      i < 6 && put.code !== 0 && /ssh|rpc|deadline|timed out|connect/i.test(put.stderr);
      i++
    ) {
      await new Promise((res) => setTimeout(res, 15_000));
      put = await ghCodespace(token, ["ssh", "-c", r.codespace, "--", "bash -s"], {
        input: `${script}\n`,
        timeoutMs: 180_000,
      });
    }
    if (put.code !== 0)
      throw new GitError(
        `Couldn't set up the codespace: ${(put.stderr + put.stdout).trim().split("\n").slice(-3).join(" ")}`,
      );
    // GitHub falls back to a bare recovery container when the dev container can't be built.
    const check = await ghCodespace(
      token,
      ["ssh", "-c", r.codespace, "--", "test -x /usr/local/share/rig-init.sh && echo rig-ready"],
      { timeoutMs: 120_000 },
    );
    if (!check.stdout.includes("rig-ready"))
      throw new GitError(
        "GitHub couldn't build the codespace's container (it started a recovery container instead). Open the codespace in the browser to see why, then remove and set up again.",
      );
    // A development build has no published rig-server.mjs for its version: copy this one in.
    const bundle = localServerBundle();
    if (bundle) {
      const cp = await ghCodespace(token, [
        "cp",
        "-c",
        r.codespace,
        "-e",
        bundle,
        `remote:${CLOUD_HOME}/server/rig-server-${VERSION}.mjs`,
      ]);
      if (cp.code !== 0) throw new GitError(`Couldn't copy Rig in: ${cp.stderr.trim()}`);
    }
    const go = await ghCodespace(
      token,
      [
        "ssh",
        "-c",
        r.codespace,
        "--",
        `setsid nohup ${CLOUD_HOME}/start.sh >/dev/null 2>&1 < /dev/null & sleep 1; echo started`,
      ],
      { timeoutMs: 120_000 },
    );
    if (go.code !== 0)
      throw new GitError(`Couldn't start Rig in the codespace: ${go.stderr.trim()}`);
  }

  // ---------- Projects ----------

  private record(projectId: string): ProjectRecord {
    let r = this.file.projects[projectId];
    if (!r) {
      const p = this.store.getProject(projectId);
      r = {
        key: projectKey(p ?? { id: projectId, name: "project" }),
        lastSyncAt: null,
        lastSyncError: null,
        importedExport: null,
        pendingWork: null,
      };
      this.file.projects[projectId] = r;
    }
    return r;
  }

  /** Where the cloud gets the project's code, or why it can't have it. */
  private async sourceOf(
    project: Project,
    r: ProjectRecord,
  ): Promise<{ source: CodeSource } | { unavailable: string }> {
    if (!existsSync(project.path)) return { unavailable: "Its folder isn't on this computer." };
    const top = await run("git", ["rev-parse", "--show-toplevel"], { cwd: project.path });
    if (top.code !== 0) return { unavailable: "It isn't a git repository." };
    const head = await run("git", ["rev-parse", "--verify", "HEAD"], { cwd: project.path });
    if (head.code !== 0) return { unavailable: "It has no commits yet." };
    const remote = await githubRemote(project.path);
    if (remote) {
      const { owner, repo } = remote.repo;
      const account = await accountFor(owner, repo);
      if (account) return { source: { kind: "github", owner, repo, account } };
    }
    // Not on GitHub (or no account reaches it): its commits go to rig-cloud.
    const c = this.file.computer;
    if (!c) return { unavailable: "There's no cloud computer yet." };
    const sha = head.stdout.trim();
    if (r.codePushed !== sha) {
      const gh = await this.gh(c.account);
      await gitOk(
        gh.token,
        [
          "push",
          "--force",
          "--quiet",
          `https://github.com/${c.account}/${SNAPSHOT_REPO}.git`,
          `HEAD:refs/heads/${codeBranch(r.key)}`,
        ],
        project.path,
        600_000,
      );
      r.codePushed = sha;
    }
    return { source: { kind: "rig-cloud", branch: codeBranch(r.key) } };
  }

  // ---------- Snapshots ----------

  async syncAll(_why: string, force = false) {
    if (!this.file.computer) return;
    for (const p of this.store.listProjects()) await this.sync(p.id, force).catch(() => {});
    await this.pushIndex().catch(() => {});
    await this.syncSignIns().catch((e) =>
      console.log(`[rig:cloud] sign-ins: ${(e as Error).message}`),
    );
  }

  /** Uploads the project's snapshot if anything changed. */
  sync(projectId: string, force = false): Promise<void> {
    const running = this.syncing.get(projectId);
    if (running) return running;
    const p = this.doSync(projectId, force).finally(() => this.syncing.delete(projectId));
    this.syncing.set(projectId, p);
    return p;
  }

  private async doSync(projectId: string, force: boolean) {
    const c = this.file.computer;
    const project = this.store.getProject(projectId);
    if (!c || !project) return;
    const r = this.record(projectId);
    const dir = join(dataDir(), "cloud", r.key, "snapshot");
    try {
      const where = await this.sourceOf(project, r);
      if ("unavailable" in where) {
        this.unavailable[projectId] = where.unavailable;
        return;
      }
      delete this.unavailable[projectId];
      const gh = await this.gh(c.account);
      const meta = await buildSnapshot({
        store: this.store,
        project,
        out: dir,
        source: where.source,
        computer: this.computerName,
        ackCloudExport: r.importedExport,
        idleMinutes: this.file.settings.idleMinutes,
      });
      // meta.json changes every time (its generation); upload only for real changes.
      const stable = JSON.stringify({ ...meta, generation: 0, takenAt: 0 });
      const metaFile = join(dir, "meta.json");
      const full = readFileSync(metaFile, "utf8");
      writeFileSync(metaFile, stable);
      const repo = `${c.account}/${SNAPSHOT_REPO}`;
      let pushed = false;
      try {
        pushed = await pushFolder(
          gh.token,
          repo,
          dir,
          snapshotBranch(r.key),
          `Snapshot of ${this.computerName}`,
          force ? String(Date.now()) : "",
        );
      } finally {
        writeFileSync(metaFile, full);
      }
      if (pushed || force)
        // Again with the real meta.json, so the cloud sees the new generation.
        await pushFolder(
          gh.token,
          repo,
          dir,
          snapshotBranch(r.key),
          `Snapshot of ${this.computerName}`,
          String(meta.generation),
        );
      r.lastSyncAt = Date.now();
      r.lastSyncError = null;
    } catch (e) {
      r.lastSyncError = (e as Error).message;
    } finally {
      this.save();
      this.emit();
    }
  }

  /** The project list the cloud computer goes by, and this computer's description. */
  private async pushIndex() {
    const c = this.file.computer;
    if (!c) return;
    const projects: IndexEntry[] = [];
    for (const p of this.store.listProjects()) {
      const r = this.file.projects[p.id];
      if (r?.lastSyncAt && !this.unavailable[p.id])
        projects.push({ id: p.id, name: p.name, key: r.key });
    }
    const dir = join(dataDir(), "cloud", "index");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "projects.json"),
      `${JSON.stringify({ projects, idleMinutes: this.file.settings.idleMinutes }, null, 2)}\n`,
    );
    const first = this.store.listProjects()[0];
    if (first)
      writeFileSync(
        join(dir, "computer.md"),
        await describeComputer(this.store, first, this.computerName),
      );
    const gh = await this.gh(c.account);
    await pushFolder(gh.token, `${c.account}/${SNAPSHOT_REPO}`, dir, INDEX_BRANCH, "Projects");
  }

  // ---------- Sign-ins ----------

  /** Takes in logins the cloud refreshed, then sends this computer's when one changed. */
  async syncSignIns() {
    const c = this.file.computer;
    if (!c) return;
    const gh = await this.gh(c.account);
    const repo = `${c.account}/${SNAPSHOT_REPO}`;
    const skip = new Set(this.file.keychainDenied);
    const read = () =>
      readSignIns({
        platform: process.platform === "darwin" ? "mac" : "linux",
        skipKeychain: skip,
        from: "computer",
      });
    const before = await read();
    const inDir = join(dataDir(), "cloud", "signins-in");
    const got = await pullFolder(gh.token, repo, SIGNINS_FROM_CLOUD, inDir).catch(() => null);
    const blob = got && existsSync(join(inDir, "signins.bin"));
    const incoming = blob
      ? openBundle(readFileSync(join(inDir, "signins.bin")), c.signInKey)
      : null;
    if (incoming)
      await applySignIns({
        incoming,
        mine: before.bundle,
        platform: process.platform === "darwin" ? "mac" : "linux",
      });
    const now = await read();
    if (now.denied.length) {
      this.file.keychainDenied = [...new Set([...this.file.keychainDenied, ...now.denied])];
      this.save();
    }
    const bundle: SignInBundle = { ...now.bundle, gh: await this.cloudTokens() };
    const problems: string[] = [];
    if (this.file.keychainDenied.length)
      problems.push(
        "Rig wasn't allowed to read some sign-ins from the Keychain. Turn the cloud computer's sign-ins on again in Settings → Cloud to be asked once more.",
      );
    if (bundle.signIns.cursor)
      problems.push(
        "Cursor: if it says you're signed out in the cloud, make an API key in Cursor's dashboard and sign in with it there.",
      );
    this.lastSignIns = { names: signedInNames(bundle), problems };
    const hash = bundleHash(bundle);
    if (hash === this.sentSignIns) return;
    const outDir = join(dataDir(), "cloud", "signins-out");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "signins.bin"), sealBundle(bundle, c.signInKey));
    await pushFolder(gh.token, repo, outDir, SIGNINS_FROM_COMPUTER, "Sign-ins (encrypted)", hash);
    this.sentSignIns = hash;
    this.emit();
  }

  /** Lets Rig ask for the Keychain again (after a "Deny"). */
  retrySignIns() {
    this.file.keychainDenied = [];
    this.sentSignIns = null;
    this.save();
    void this.syncSignIns().catch(() => {});
  }

  // ---------- Work from the cloud ----------

  async checkAll() {
    if (!this.file.computer) return;
    await this.syncSignIns().catch(() => {});
    for (const id of Object.keys(this.file.projects)) await this.check(id).catch(() => {});
  }

  /** Takes in threads the cloud worked on and notes changed files to bring back. */
  async check(projectId: string) {
    const c = this.file.computer;
    const r = this.file.projects[projectId];
    if (!c || !r || !this.store.getProject(projectId)) return;
    const gh = await this.gh(c.account);
    const dir = join(dataDir(), "cloud", r.key, "from-cloud");
    const commit = await pullFolder(
      gh.token,
      `${c.account}/${SNAPSHOT_REPO}`,
      exportBranch(r.key),
      dir,
    );
    if (!commit) return;
    if (this.takeIn(projectId, r, dir)) {
      const bundle = join(dir, "work.bundle");
      if (existsSync(bundle)) copyFileSync(bundle, join(dataDir(), "cloud", r.key, "work.bundle"));
      this.save();
      // The ack goes out with the next snapshot: the cloud may now take newer ones.
      await this.sync(projectId, true).catch(() => {});
      this.emit();
    }
  }

  /** Imports an export's threads and sessions. False when it was taken in already. */
  private takeIn(
    projectId: string,
    r: { importedExport: string | null; pendingWork: CloudWork | null },
    dir: string,
  ): boolean {
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as CloudExportMeta;
    if (meta.exportId === r.importedExport) return false;
    const file = JSON.parse(readFileSync(join(dir, "threads.json"), "utf8")) as ThreadsFile;
    let threads = 0;
    for (const { thread, events } of file.threads) {
      if (!meta.threadsChanged.includes(thread.id)) continue;
      const local = this.store.getThread(thread.id);
      const from = meta.fromSeq[thread.id] ?? 0;
      // Messages here after the snapshot that the cloud doesn't have: both sides went on.
      const cloudSeen = new Set(events.map((e) => `${e.seq}:${e.createdAt}`));
      const divergent =
        local !== undefined &&
        local.lastSeq > from &&
        this.store
          .eventsAfter(thread.id, from)
          .some((e) => !cloudSeen.has(`${e.seq}:${e.createdAt}`));
      if (local && divergent) {
        // Both sides went on: keep this computer's thread and add the cloud's as its own.
        const copy: Thread = {
          ...thread,
          id: crypto.randomUUID(),
          title: `${thread.title} (cloud)`,
          sessionId: null,
        };
        this.store.importThread(
          copy,
          projectId,
          events.map((e) => ({ ...e, threadId: copy.id })),
        );
        this.broadcast({
          type: "thread.upserted",
          thread: this.store.getThread(copy.id) as Thread,
        });
      } else {
        const keep = local?.sessionId ?? null;
        // Claude Code and Codex sessions continue from the cloud's copy.
        this.store.importThread(
          { ...thread, sessionId: thread.sessionId ?? keep },
          projectId,
          events.filter((e) => e.seq > (local?.lastSeq ?? 0)),
        );
        this.broadcast({
          type: "thread.upserted",
          thread: this.store.getThread(thread.id) as Thread,
        });
      }
      threads++;
    }
    const project = this.store.getProject(projectId);
    if (project) importSessionFiles(join(dir, "sessions"), project.path);
    r.importedExport = meta.exportId;
    if (meta.files.length > 0)
      r.pendingWork = {
        branch: meta.branch,
        base: meta.base,
        files: meta.files,
        threads,
        at: meta.at,
        ...(meta.bundle ? { bundle: true } : {}),
      };
    return true;
  }

  /** Applies the cloud's changes to the files here (3-way), or drops them. */
  async bringBack(
    projectId: string,
    apply: boolean,
  ): Promise<{ applied: boolean; conflicts: string[]; branch?: string }> {
    const r = this.file.projects[projectId];
    if (!r?.pendingWork) throw new GitError("There's no cloud work to bring back.");
    const work = r.pendingWork;
    const project = this.store.getProject(projectId);
    if (!project) throw new GitError("Project not found");
    if (!apply) {
      // Not into the files: onto a branch of its own here, to look at or merge later.
      let branch: string | undefined;
      if (work.bundle) {
        const bundle = join(dataDir(), "cloud", r.key, "work.bundle");
        const stamp = new Date(work.at).toISOString().slice(0, 16).replace(/[-:T]/g, "");
        branch = `rig-cloud-work/${stamp}`;
        const f = await git(
          null,
          ["fetch", "--quiet", bundle, `${work.branch}:refs/heads/${branch}`],
          project.path,
          300_000,
        );
        if (f.code !== 0)
          throw new GitError(
            `Couldn't save the cloud's changes: ${f.stderr.trim().split("\n").pop()}`,
          );
      } else branch = work.branch;
      r.pendingWork = null;
      this.save();
      this.emit();
      return { applied: false, conflicts: [], branch };
    }
    if (work.bundle) {
      const bundle = join(dataDir(), "cloud", r.key, "work.bundle");
      if (!existsSync(bundle))
        throw new GitError("The cloud's work isn't on this computer anymore.");
      const f = await git(
        null,
        ["fetch", "--quiet", bundle, `+${work.branch}:refs/rig/cloud-work`],
        project.path,
        300_000,
      );
      if (f.code !== 0)
        throw new GitError(
          `Couldn't read the cloud's changes: ${f.stderr.trim().split("\n").pop()}`,
        );
    } else {
      // Left by a per-project codespace: a branch of the project's repo.
      const legacy = r.legacyRepo;
      if (!legacy) throw new GitError("The cloud's work isn't reachable anymore.");
      const gh = await this.gh(legacy.account);
      await gitOk(
        gh.token,
        [
          "fetch",
          "--quiet",
          `https://github.com/${legacy.owner}/${legacy.repo}.git`,
          `+refs/heads/${work.branch}:refs/rig/cloud-work`,
        ],
        project.path,
        300_000,
      );
    }
    const diff = await git(
      null,
      ["diff", "--binary", work.base, "refs/rig/cloud-work"],
      project.path,
      60_000,
    );
    if (diff.code !== 0)
      throw new GitError(`Couldn't read the cloud's changes: ${diff.stderr.trim()}`);
    // Straight onto the files first: the usual case is that they're as the snapshot had them,
    // uncommitted changes and all (which a 3-way apply refuses: "does not match index").
    let res = await run("git", ["apply", "--whitespace=nowarn", "-"], {
      cwd: project.path,
      input: diff.stdout,
      timeoutMs: 120_000,
    });
    // Changed here since: merge them, leaving conflict markers where both sides changed.
    if (res.code !== 0)
      res = await run("git", ["apply", "--3way", "--whitespace=nowarn", "-"], {
        cwd: project.path,
        input: diff.stdout,
        timeoutMs: 120_000,
      });
    const conflicts = [...(res.stderr + res.stdout).matchAll(/^U\s+(.+)$|conflicts? in (.+)$/gm)]
      .map((m) => (m[1] ?? m[2] ?? "").trim())
      .filter(Boolean);
    if (res.code !== 0 && !conflicts.length)
      throw new GitError(
        `Couldn't apply the cloud's changes (${res.stderr.trim().split("\n").slice(-1).join(" ")}). Put them on a branch instead and merge from there.`,
      );
    // Like an agent's edits: changed files, nothing staged (the user's own staging stays).
    if (!conflicts.length) await git(null, ["reset", "-q", "--", ...work.files], project.path);
    await git(null, ["update-ref", "-d", "refs/rig/cloud-work"], project.path);
    if (!work.bundle && r.legacyRepo && !conflicts.length) {
      const l = r.legacyRepo;
      const gh = await this.gh(l.account);
      await deleteRemoteBranch(gh.token, `${l.owner}/${l.repo}`, work.branch, project.path).catch(
        () => {},
      );
    }
    r.pendingWork = null;
    this.save();
    void this.sync(projectId, true).catch(() => {});
    this.emit();
    return { applied: true, conflicts };
  }

  // ---------- Before 0.6.87: one codespace per project ----------

  /** Takes in what each per-project codespace left, then deletes it and its startup branch. */
  async migrateLegacy() {
    for (const l of Object.values(this.file.legacy)) {
      const project = this.store.getProject(l.projectId);
      try {
        const gh = await this.gh(l.account);
        const key = legacyKey(l.owner, l.repo);
        if (project) {
          const dir = join(dataDir(), "cloud", key, "from-cloud");
          const commit = await pullFolder(
            gh.token,
            `${l.account}/${SNAPSHOT_REPO}`,
            exportBranch(key),
            dir,
          );
          const r = this.record(l.projectId);
          r.importedExport = l.importedExport;
          r.pendingWork = l.pendingWork;
          r.legacyRepo = { owner: l.owner, repo: l.repo, account: l.account };
          if (commit) this.takeIn(l.projectId, r, dir);
          // A new export for the new cloud computer starts from nothing.
          r.importedExport = null;
        }
        if (l.codespace) await deleteCodespace(gh, l.codespace);
        await deleteBranch(gh, l.owner, l.repo, CLOUD_BRANCH);
        for (const b of [snapshotBranch(key), exportBranch(key)])
          await deleteBranch(gh, l.account, SNAPSHOT_REPO, b);
        rmSync(join(dataDir(), "cloud", key), { recursive: true, force: true });
        delete this.file.legacy[l.projectId];
        this.save();
        console.log(`[rig:cloud] replaced ${l.owner}/${l.repo}'s own codespace`);
      } catch (e) {
        console.log(
          `[rig:cloud] couldn't replace ${l.owner}/${l.repo}'s codespace yet: ${(e as Error).message}`,
        );
      }
    }
    this.emit();
  }

  // ---------- Waking, stopping, removing ----------

  private computer(): ComputerRecord {
    const c = this.file.computer;
    if (!c?.codespace) throw new GitError("There's no cloud computer.");
    return c;
  }

  async wake() {
    const c = this.computer();
    const gh = await this.gh(c.account);
    const cs = await getCodespace(gh, c.codespace);
    if (!cs)
      throw new GitError("The codespace is gone. Remove the cloud computer and set it up again.");
    if (cs.state !== "Available" && cs.state !== "Starting") await startCodespace(gh, c.codespace);
    this.state = null;
    this.emit();
  }

  async stopCloud() {
    const c = this.computer();
    await stopCodespace(await this.gh(c.account), c.codespace);
    this.state = null;
    this.emit();
  }

  async remove() {
    const c = this.file.computer;
    if (!c) throw new GitError("There's no cloud computer.");
    const gh = await this.gh(c.account);
    if (c.codespace) await deleteCodespace(gh, c.codespace);
    // The branches Rig made in rig-cloud for it, by name (nothing else in the repo).
    const branches = [COMPUTER_BRANCH, INDEX_BRANCH, SIGNINS_FROM_COMPUTER, SIGNINS_FROM_CLOUD];
    for (const r of Object.values(this.file.projects))
      branches.push(snapshotBranch(r.key), exportBranch(r.key), codeBranch(r.key));
    for (const b of branches) await deleteBranch(gh, c.account, SNAPSHOT_REPO, b).catch(() => {});
    for (const r of Object.values(this.file.projects))
      if (!r.pendingWork) rmSync(join(dataDir(), "cloud", r.key), { recursive: true, force: true });
    rmSync(join(dataDir(), "cloud", "index"), { recursive: true, force: true });
    rmSync(join(dataDir(), "cloud", "signins-in"), { recursive: true, force: true });
    rmSync(join(dataDir(), "cloud", "signins-out"), { recursive: true, force: true });
    this.file.computer = null;
    // Work not brought back stays until the user decides.
    for (const [id, r] of Object.entries(this.file.projects))
      if (!r.pendingWork) delete this.file.projects[id];
    // Removed on purpose: don't set it up again by itself.
    this.file.settings.autoSetup = false;
    this.sentSignIns = null;
    this.state = null;
    this.save();
    this.emit();
  }

  /** Relay keys and wake details for a paired phone. */
  async phoneComputers(): Promise<CloudPhoneComputer[]> {
    const c = this.file.computer;
    if (!c?.codespace) return [];
    // No GitHub token: phones wake it through GitHub's own sign-in (apps/web/src/lib/cloud-wake.ts).
    return [
      {
        projectId: "all",
        name: `${this.computerName} (cloud)`,
        relay: { room: c.relay.room, secret: c.relay.secret },
        codespace: c.codespace,
        account: c.account,
        autoSwitch: this.file.settings.autoSwitch,
      },
    ];
  }

  hasComputer() {
    return this.file.computer !== null;
  }
}

/** The server bundle this Rig runs from, when it's the packaged one (index.mjs). */
function localServerBundle(): string | null {
  const self = process.argv[1] ?? "";
  if (self.endsWith(".mjs") && existsSync(self)) return self;
  const staged = join(process.cwd(), "..", "desktop", "stage", "server", "index.mjs");
  return process.env.RIG_DEV_SERVER_BUNDLE ?? (existsSync(staged) ? staged : null);
}
