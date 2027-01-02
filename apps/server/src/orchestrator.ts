import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ApprovalOption,
  type Command,
  DEFAULT_APPROVAL_OPTIONS,
  type ErrorCode,
  type EventBody,
  type FileUpload,
  type ImageUpload,
  modeAutoApprovesRequest,
  type ProviderId,
  type SecretRef,
  type SecretsList,
  type ServerMessage,
  type SyncSource,
  type Thread,
} from "@rigcode/contracts";
import { accountStatus, clearAccount, linkAccount, loadAccount } from "./account.js";
import { quitProcesses, systemStats } from "./activity.js";
import { insideRoot, realPath } from "./agent-key.js";
import {
  addApp,
  appAction,
  appContext,
  appsState,
  appView,
  removeApp,
  setExistingUser,
  signInApp,
} from "./apps/index.js";
import {
  bitbucketDeclinePr,
  bitbucketDeleteBranches,
  bitbucketMergePr,
  bitbucketOverview,
} from "./bitbucket.js";
import { Cleanup } from "./cleanup.js";
import {
  deleteClerkAccount,
  listAccountSessions,
  revokeAccountSession,
  setAccountPassword,
  updateAccountProfile,
  verifyClerkJwtClaims,
} from "./clerk-auth.js";
import type { CloudManager } from "./cloud/manager.js";
import type { CloudRuntime } from "./cloud/runtime.js";
import { dataDir } from "./config.js";
import { flushCrashReports, recordCrash, setCrashConsent } from "./crash-reports.js";
import { systemChecks } from "./doctor.js";
import { getEvents } from "./events.js";
import { mediaOverSocket, saveFiles, saveImages, searchFiles } from "./files.js";
import {
  abortMerge,
  compareBranches,
  createWorktree,
  ensureGitRepo,
  ensureWorktree,
  GitError,
  gitCommit,
  gitDiff,
  gitStatus,
  mergeIntoBase,
  removeWorktree,
  slugify,
  updateFromBase,
} from "./git.js";
import {
  closePr,
  createPr,
  deleteBranches,
  githubIssues,
  githubOverview,
  githubPreviews,
  githubRemote,
  githubRepos,
  githubSetup,
  githubStatus,
  mergePr,
  publishToGithub,
  push,
  setGithubAccount,
  withBotToken,
  withRepo,
} from "./github.js";
import { BOT_TRAILER, githubApp, withRigFooter, withTrailer } from "./github-app.js";
import { gitlabCloseMr, gitlabDeleteBranches, gitlabMergeMr, gitlabOverview } from "./gitlab.js";
import { injectionHint, maskSecrets, maskText, sensitiveTarget } from "./guard.js";
import { detectIntegrations } from "./integrations-detect.js";
import { configureIssueTrackers, getIssueTrackersStatus } from "./issue-trackers.js";
import { setRunningTurns, stopKeepAwake } from "./keep-awake.js";
import { installedModels, LocalModels } from "./local-models.js";
import { getNews } from "./news.js";
import {
  loadPairing,
  pairingStatus as readPairingStatus,
  rotatePairingToken,
  setPairingEnabled,
  setRelayEnabled,
  setRelayKeepAwake,
} from "./pairing.js";
import { isAuthFailure, rewriteAuthError } from "./providers/auth.js";
import type { ProviderRegistry } from "./providers/registry.js";
import { withSaverNote } from "./providers/token-saver.js";
import type {
  ApprovalAnswer,
  ApprovalDecision,
  ApprovalRequest,
  TurnInput,
} from "./providers/types.js";
import { pushRegister, pushStatus, pushTest, pushUnregister } from "./push.js";
import { applyRelay } from "./relay-host.js";
import {
  environmentsFingerprint,
  hostDaemon,
  hostDaemonGenerate,
  hostDaemonInstall,
  hostService,
  hostStatusFingerprint,
  listEnvironments,
  relayRegister,
  relayStatus,
} from "./remote.js";
import { reviewRequests } from "./review-requests.js";
import { detectSecrets, replaceSecrets } from "./secret-detect.js";
import { availableSkills, skillMentionsNote } from "./skills/available.js";
import { NATIVE_SKILLS, Skills } from "./skills/index.js";
import {
  SlackError,
  slackChannels,
  slackConnect,
  slackDisconnect,
  slackFile,
  slackHistory,
  slackManifestUrl,
  slackMentions,
  slackPost,
  slackSearch,
  slackStatus,
} from "./slack.js";
import { DEFAULT_TITLE, type Store } from "./store.js";
import { historyCountLabel, loadImportedHistory } from "./sync/history.js";
import { Terminals } from "./terminals.js";
import { TrackerError, trackerBoard, trackerSetStatus, trackerStatuses } from "./tracker-board.js";
import {
  heldFromEnv,
  normalizeName,
  setVaultProjectResolver,
  toInfo,
  type VaultEntry,
  vault,
} from "./vault.js";
import { buildHandoffSeed, handoffResult, listSubagents } from "./wave-agents.js";
import { listForges, listIssues, listPrStacks, listRepos } from "./wave-git.js";
import {
  browserPreview,
  createThreadGroup,
  deleteThreadGroup,
  dictationStatus,
  listDevices,
  listThreadGroups,
  listWorkflows,
  threadPopOut,
  updateThreadGroup,
} from "./wave-workspace.js";

type PendingApproval = {
  options: ApprovalOption[];
  settle: (answer: ApprovalAnswer) => void;
  /** ApprovalRequest.always key, if the request offered "always allow". */
  alwaysKey?: string;
};

type RunningTurn = {
  abort: AbortController;
  approvals: Map<string, PendingApproval>;
  done: Promise<void>;
  /** Set when the watchdog stopped the turn. */
  stalled: boolean;
  /** Wall-clock start; used for "Completed in …" when the provider omits durationMs. */
  startedAt: number;
};

export type OrchestratorOptions = {
  /** Stop a turn when the agent is silent this long (not counting time waiting on the user). */
  idleTimeoutMs?: number;
  /**
   * Stop a turn that never produced any output (delta/event/session) within this long.
   * Shorter than idleTimeoutMs so a hung agent launch fails fast.
   */
  firstOutputTimeoutMs?: number;
  /** Most turns that may run at once across all threads. */
  maxRunning?: number;
  /** Where per-thread worktrees are created. */
  worktreeRoot?: string;
};

const envNumber = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export class UserError extends Error {
  constructor(
    message: string,
    readonly code?: ErrorCode,
  ) {
    super(message);
  }
}

/** Option id of the "always allow" choice added to Allow / Deny. */
const ALWAYS = "always";

const FRESH_START_PROMPT = `Write a handoff summary so this work can continue in a fresh conversation. Don't run tools or change files. Cover: the goal, what's done (files and key decisions), what's left, open questions, and anything easy to get wrong. Be specific and brief, under 400 words, as plain notes for whoever picks this up.`;

export class Orchestrator {
  private running = new Map<string, RunningTurn>();
  /** Per thread: actions the user chose to always allow (ApprovalRequest.always keys). */
  private alwaysAllowed = new Map<string, Set<string>>();
  private idleTimeoutMs: number;
  private firstOutputTimeoutMs: number;
  private maxRunning: number;
  private worktreeRoot: string;
  /** Filled in after the HTTP server binds (for pairing.status). */
  port = 0;
  /** Closes every phone and browser connection (set by index.ts from the HTTP app). */
  disconnectRemote: () => void = () => {};
  /** This computer's cloud computers (not set when this Rig is itself one). */
  cloud?: CloudManager;
  /** Set when this Rig runs as a cloud computer. */
  cloudRuntime?: CloudRuntime;
  /** Actual listen host: 127.0.0.1 or 0.0.0.0. */
  bindHost = "127.0.0.1";
  /** Rig's reviewed skills, installed where the agents look for them. */
  readonly skills: Skills;
  /** Last pushed host status fingerprint — null until first observe/push. */
  private lastHostStatusFp: string | null = null;
  /** Last pushed environment list fingerprint — null until first observe/push. */
  private lastEnvironmentsFp: string | null = null;

  constructor(
    private store: Store,
    private providers: ProviderRegistry,
    private broadcast: (msg: ServerMessage) => void,
    opts: OrchestratorOptions = {},
  ) {
    this.idleTimeoutMs = opts.idleTimeoutMs ?? envNumber("RIG_AGENT_IDLE_TIMEOUT_MS", 30 * 60_000);
    this.firstOutputTimeoutMs =
      opts.firstOutputTimeoutMs ?? envNumber("RIG_AGENT_FIRST_OUTPUT_TIMEOUT_MS", 5 * 60_000);
    this.maxRunning = opts.maxRunning ?? envNumber("RIG_MAX_RUNNING_TURNS", 8);
    this.worktreeRoot = opts.worktreeRoot ?? join(dataDir(), "worktrees");
    this.terminals = new Terminals(broadcast);
    // Agents get the secrets of the project they work in (vault.ts).
    setVaultProjectResolver((cwd) => this.projectIdForCwd(cwd));
    // Clients ask for the list again; values are never sent around.
    vault()?.onChange(() => broadcast({ type: "secrets.changed" }));
    for (const [id, adapter] of providers.all()) {
      adapter.onFollowUp?.((sessionId) => this.followUp(id, sessionId));
      adapter.onBackground?.((sessionId, tasks) => this.background(id, sessionId, tasks));
    }
    // Someone with projects used Rig before Apps: their rail keeps what it showed (apps/index.ts).
    setExistingUser(() => this.store.listProjects().length > 0);
    this.skills = new Skills({ storeDir: join(dataDir(), "skills") });
    this.local = new LocalModels(broadcast, () => {
      void this.providers
        .refresh()
        .then((providers) => broadcast({ type: "providers", providers }));
    });
    this.cleanup = new Cleanup({
      dataDir: dataDir(),
      worktreeRoot: this.worktreeRoot,
      projects: () => {
        const last = new Map<string, number>();
        for (const t of this.store.listThreads())
          last.set(t.projectId, Math.max(last.get(t.projectId) ?? 0, t.updatedAt));
        return this.store.listProjects().map((p) => ({
          id: p.id,
          name: p.name,
          path: p.path,
          lastUsedAt: last.get(p.id) ?? null,
        }));
      },
      worktrees: () =>
        this.store.listThreads().flatMap((t) =>
          t.worktree
            ? [
                {
                  path: t.worktree.path,
                  branch: t.worktree.branch,
                  threadTitle: t.title,
                  archived: t.archivedAt !== null,
                  lastUsedAt: t.updatedAt,
                },
              ]
            : [],
        ),
      busyPaths: () =>
        [...this.running.keys()].flatMap((id) => {
          const t = this.store.getThread(id);
          const p = t && this.store.getProject(t.projectId);
          return t?.worktree ? [t.worktree.path] : p ? [p.path] : [];
        }),
      models: async () =>
        ((await installedModels()) ?? []).map((m) => ({ id: m.id, sizeBytes: m.sizeBytes })),
      removeModel: (id) => this.local.remove(id),
      // A dev checkout runs from its own folder: never clear the dependencies it runs on.
      ownPaths: [fileURLToPath(new URL("..", import.meta.url))],
    });
  }

  private local: LocalModels;

  private cleanup: Cleanup;

  private terminals: Terminals;

  /** Repairs state left behind by a crash or restart. Call once on boot. */
  recover() {
    for (const t of this.store.listThreads()) {
      if (t.status !== "running") continue;
      for (const approvalId of this.store.unresolvedApprovals(t.id))
        this.store.appendEvent(t.id, { type: "approval.resolved", approvalId, decision: "deny" });
      this.store.appendEvent(t.id, {
        type: "turn.completed",
        outcome: "interrupted",
        message: "Rig was restarted while this turn was running.",
      });
      this.store.updateThread(t.id, { status: "idle" });
    }
  }

  /**
   * `caller.local`: this computer's own window. Only it is given the pairing token, the pairing
   * link and the LAN secret. `caller.via` is how a phone got in (end to end on the Wi‑Fi or through
   * the relay, both with a pairing secret it already holds): those get the relay keys.
   * secret; phones (on the Wi-Fi or through the relay) already have what they need.
   */
  async handle(
    cmd: Command,
    caller: { local: boolean; via?: "local" | "lan" | "relay" } = { local: true },
  ): Promise<unknown> {
    switch (cmd.type) {
      case "project.add":
        return this.addProject(cmd.path, cmd.create === true);
      case "project.remove": {
        for (const t of this.store.listThreads().filter((t) => t.projectId === cmd.projectId))
          await this.deleteThread(t.id);
        this.terminals.close(`p:${cmd.projectId}`);
        this.store.removeProject(cmd.projectId);
        this.broadcast({ type: "project.removed", projectId: cmd.projectId });
        return;
      }
      case "project.rename": {
        if (!this.store.getProject(cmd.projectId)) throw new UserError("Project not found");
        const project = this.store.renameProject(cmd.projectId, cmd.name.trim());
        this.broadcast({ type: "project.upserted", project });
        return project;
      }
      case "project.reveal": {
        const project = this.store.getProject(cmd.projectId);
        if (!project) throw new UserError("Project not found");
        const { revealInFileManager } = await import("./reveal.js");
        try {
          await revealInFileManager(project.path);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
        return { ok: true as const };
      }
      case "path.reveal": {
        const { revealInFileManager } = await import("./reveal.js");
        const raw = cmd.path.trim().replace(/^~(?=$|\/)/, homedir());
        try {
          await revealInFileManager(raw);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
        return { ok: true as const };
      }
      case "thread.create": {
        if (!this.store.getProject(cmd.projectId)) throw new UserError("Project not found");
        const provider = cmd.provider ?? "claude";
        this.requireUsableProvider(provider);
        const thread = this.store.createThread(
          cmd.projectId,
          provider,
          cmd.model ?? null,
          null,
          cmd.saveTokens === true,
        );
        this.broadcast({ type: "thread.upserted", thread });
        return thread;
      }
      case "thread.setSaveTokens": {
        this.requireThread(cmd.threadId);
        return this.emitThread(
          this.store.updateThread(cmd.threadId, { saveTokens: cmd.on }, false),
        );
      }
      case "thread.branch":
        return this.branchThread(cmd.threadId, cmd.seq);
      case "thread.freshStart":
        return this.freshStart(cmd.threadId);
      case "thread.handoff": {
        const from = this.requireThread(cmd.threadId);
        this.requireUsableProvider(cmd.toProvider);
        const captured = cmd.summary?.trim() ? this.captureSecrets(cmd.summary.trim()) : null;
        const summary = captured?.text || null;
        const seed = buildHandoffSeed({
          from,
          toProvider: cmd.toProvider,
          summary: summary ?? undefined,
        });
        const thread = this.store.createThread(from.projectId, cmd.toProvider, null, from.id);
        // Copy approval mode so the handoff target feels continuous.
        let next = this.store.updateThread(
          thread.id,
          { mode: from.mode, title: seed.title },
          false,
        );
        this.append(next.id, {
          type: "notice",
          level: seed.notice.level,
          text: seed.notice.text,
        });
        if (seed.summaryMessage) {
          this.append(next.id, {
            type: "user.message",
            text: seed.summaryMessage.text,
            ...(captured?.refs.length ? { secrets: captured.refs } : {}),
          });
          if (captured) this.noteSaved(next.id, captured);
        }
        next = this.store.getThread(next.id) as Thread;
        this.emitThread(next);
        return handoffResult({
          newThreadId: next.id,
          fromThreadId: from.id,
          toProvider: cmd.toProvider,
          summary,
        });
      }
      case "subagents.list": {
        this.requireThread(cmd.threadId);
        return listSubagents(this.store, cmd.threadId);
      }
      case "thread.setProvider": {
        const thread = this.requireThread(cmd.threadId);
        if (thread.provider === cmd.provider) return thread;
        if (thread.lastSeq > 0 || this.running.has(cmd.threadId))
          throw new UserError(
            "The agent can't be changed after the conversation started. Start a new thread instead.",
          );
        this.requireUsableProvider(cmd.provider);
        return this.emitThread(
          this.store.updateThread(cmd.threadId, { provider: cmd.provider, model: null }),
        );
      }
      case "thread.setModel": {
        this.requireThread(cmd.threadId);
        if (this.running.has(cmd.threadId))
          throw new UserError("Wait for the current turn to finish before changing the model");
        const model = cmd.model?.trim() || null;
        return this.emitThread(this.store.updateThread(cmd.threadId, { model }));
      }
      case "git.status":
        return this.withGit(() => this.status(cmd.projectId, cmd.threadId));
      case "git.github":
        return githubStatus(this.gitCwd(cmd.projectId, cmd.threadId));
      case "cloud.status":
        if (this.cloudRuntime) return this.cloudRuntime.status();
        return this.requireCloud().status(true);
      case "cloud.setup":
        return this.withGit(async () => {
          this.requireCloud().setup();
          return this.requireCloud().status();
        });
      case "cloud.remove":
        return this.withGit(() => this.requireCloud().remove());
      case "cloud.sync": {
        const cloud = this.requireCloud();
        return this.withGit(async () => {
          if (cmd.projectId) await cloud.sync(cmd.projectId, true);
          else await cloud.syncAll("manual", true);
          await (cmd.projectId ? cloud.check(cmd.projectId) : cloud.checkAll());
          return cloud.status();
        });
      }
      case "cloud.signIns":
        this.requireCloud().retrySignIns();
        return this.requireCloud().status();
      case "cloud.wake":
        return this.withGit(() => this.requireCloud().wake());
      case "cloud.stop":
        return this.withGit(() => this.requireCloud().stopCloud());
      case "cloud.bringBack": {
        const path = this.requireProject(cmd.projectId).path;
        return this.serial(path, () =>
          this.withGit(() => this.requireCloud().bringBack(cmd.projectId, cmd.apply)),
        );
      }
      case "cloud.settings":
        return this.requireCloud().setSettings({
          ...(cmd.idleMinutes !== undefined ? { idleMinutes: cmd.idleMinutes } : {}),
          ...(cmd.autoSwitch !== undefined ? { autoSwitch: cmd.autoSwitch } : {}),
          ...(cmd.autoSetup !== undefined ? { autoSetup: cmd.autoSetup } : {}),
        });
      case "cloud.phoneComputers":
        // A phone is asking: one is paired, so the cloud computer can be set up for it. The
        // desktop window asks too, for its environment menu; that says nothing about phones.
        if (!cmd.desktop) this.cloud?.notePhone();
        return this.cloud ? this.cloud.phoneComputers() : [];
      case "github.setup":
        return this.withGit(() =>
          withRepo(cmd.repo, () => githubSetup(this.gitCwd(cmd.projectId, cmd.threadId))),
        );
      case "github.setAccount":
        return this.withGit(() =>
          withRepo(cmd.repo, () =>
            setGithubAccount(this.gitCwd(cmd.projectId, cmd.threadId), cmd.login),
          ),
        );
      case "github.repos":
        return this.withGit(() =>
          githubRepos(this.gitCwd(cmd.projectId, cmd.threadId), cmd.account),
        );
      case "github.reviewRequests": {
        // Match each repo to a project, so an AI review can run with the code checked out.
        const byRepo = new Map<string, string>();
        await Promise.all(
          this.store.listProjects().map(async (p) => {
            const remote = await githubRemote(p.path).catch(() => null);
            if (!remote) return;
            const key = `${remote.repo.owner}/${remote.repo.repo}`.toLowerCase();
            if (!byRepo.has(key)) byRepo.set(key, p.id);
          }),
        );
        return reviewRequests((repo) => byRepo.get(repo.toLowerCase()) ?? null);
      }
      case "github.issues":
        return this.withGit(() =>
          withRepo(cmd.repo, () => githubIssues(this.gitCwd(cmd.projectId, cmd.threadId))),
        );
      case "github.publish": {
        const path = this.requireProject(cmd.projectId).path;
        return this.serial(path, () =>
          this.withGit(() =>
            publishToGithub(path, { account: cmd.account, name: cmd.name, private: cmd.private }),
          ),
        );
      }
      case "github.overview": {
        const cwd = this.gitCwd(cmd.projectId, cmd.threadId);
        return this.withGit(() =>
          cmd.forge === "gitlab"
            ? gitlabOverview(cwd)
            : cmd.forge === "bitbucket"
              ? bitbucketOverview(cwd)
              : withRepo(cmd.repo, () => githubOverview(cwd)),
        );
      }
      case "github.previews": {
        const cwd = this.gitCwd(cmd.projectId, cmd.threadId);
        return this.withGit(() => withRepo(cmd.repo, () => githubPreviews(cwd, cmd.numbers)));
      }
      case "github.deleteBranches": {
        const cwd = this.gitCwd(cmd.projectId, cmd.threadId);
        return this.withGit(() =>
          cmd.forge === "gitlab"
            ? gitlabDeleteBranches(cwd, cmd.branches)
            : cmd.forge === "bitbucket"
              ? bitbucketDeleteBranches(cwd, cmd.branches)
              : withRepo(cmd.repo, () => deleteBranches(cwd, cmd.branches)),
        );
      }
      case "github.closePr": {
        const cwd = this.gitCwd(cmd.projectId, cmd.threadId);
        return this.withGit(() =>
          cmd.forge === "gitlab"
            ? gitlabCloseMr(cwd, cmd.number, cmd.deleteBranch)
            : cmd.forge === "bitbucket"
              ? bitbucketDeclinePr(cwd, cmd.number, cmd.deleteBranch)
              : withRepo(cmd.repo, () => closePr(cwd, cmd.number, cmd.deleteBranch)),
        );
      }
      case "github.mergePr": {
        const cwd = this.gitCwd(cmd.projectId, cmd.threadId);
        if (cmd.forge !== "bitbucket" && cmd.method === "fast_forward")
          throw new UserError("Fast forward merges are a Bitbucket option.");
        return this.withGit(() =>
          cmd.forge === "gitlab"
            ? gitlabMergeMr(cwd, cmd.number, cmd.method, cmd.deleteBranch)
            : cmd.forge === "bitbucket"
              ? bitbucketMergePr(cwd, cmd.number, cmd.method, cmd.deleteBranch)
              : withRepo(cmd.repo, () => mergePr(cwd, cmd.number, cmd.method, cmd.deleteBranch)),
        );
      }
      case "git.push": {
        const cwd = this.gitCwd(cmd.projectId, cmd.threadId);
        return this.serial(this.requireProject(cmd.projectId).path, () =>
          this.withGit(() => push(cwd)),
        );
      }
      case "git.createPr": {
        const cwd = this.gitCwd(cmd.projectId, cmd.threadId);
        const { title, base, draft } = cmd;
        const body = githubApp.credit ? withRigFooter(cmd.body) : cmd.body;
        // Opened by rig-code[bot] where the app is installed; the branch is still pushed as you.
        const bot = await githubRemote(cwd)
          .then((r) => (r ? githubApp.botToken(`${r.repo.owner}/${r.repo.repo}`) : null))
          .catch(() => null);
        return this.serial(this.requireProject(cmd.projectId).path, () =>
          this.withGit(() => withBotToken(bot, () => createPr(cwd, { title, body, base, draft }))),
        );
      }
      case "git.diff":
        return this.withGit(() => gitDiff(this.gitCwd(cmd.projectId, cmd.threadId), cmd.path));
      case "git.commit": {
        const cwd = this.gitCwd(cmd.projectId, cmd.threadId);
        const repo = this.requireProject(cmd.projectId).path;
        return this.serial(repo, () => {
          this.requireIdleFolder(cmd.projectId, cwd, "committing");
          const message = githubApp.credit ? withTrailer(cmd.message, BOT_TRAILER) : cmd.message;
          return this.withGit(() => gitCommit(cwd, message, cmd.paths));
        });
      }
      case "git.mergeIntoBase": {
        const { thread, project, wt } = this.requireWorktree(cmd.threadId);
        return this.serial(project.path, () => {
          this.requireIdleFolder(project.id, wt.path, "merging");
          this.requireIdleFolder(project.id, project.path, "merging");
          return this.withGit(() => mergeIntoBase(project.path, wt, thread.title));
        });
      }
      case "git.updateFromBase": {
        const { project, wt } = this.requireWorktree(cmd.threadId);
        return this.serial(project.path, () => {
          this.requireIdleFolder(project.id, wt.path, "updating");
          return this.withGit(() => updateFromBase(wt));
        });
      }
      case "git.abortMerge": {
        const cwd = this.gitCwd(cmd.projectId, cmd.threadId);
        const repo = this.requireProject(cmd.projectId).path;
        return this.serial(repo, () => {
          this.requireIdleFolder(cmd.projectId, cwd, "aborting the merge");
          return this.withGit(() => abortMerge(cwd));
        });
      }
      case "thread.setWorktree":
        return this.setWorktree(cmd.threadId, cmd.enabled);
      case "providers.list": {
        if (cmd.recheck) this.providers.clearSignedOut();
        if (!cmd.refresh && this.providers.list().length) return this.providers.list();
        const providers = await this.providers.refresh();
        this.broadcast({ type: "providers", providers });
        return providers;
      }
      case "providers.install": {
        const status = this.providers.status(cmd.providerId);
        if (!status?.supported)
          throw new UserError("This agent isn't supported in this version of Rig.");
        const command = status.fix;
        const { isInAppSetupCommand, isInAppSignInCommand, runProviderInstall } = await import(
          "./providers/install.js"
        );
        if (!isInAppSetupCommand(command))
          throw new UserError(
            "This step isn't something Rig can run automatically yet. Check the setup guide.",
          );
        try {
          await runProviderInstall(cmd.providerId, command, (p) =>
            this.broadcast({
              type: "providers.installProgress",
              providerId: cmd.providerId,
              ...p,
            }),
          );
        } catch (err) {
          throw new UserError((err as Error).message);
        }
        if (isInAppSignInCommand(command)) this.providers.clearSignedOut(cmd.providerId);
        const providers = await this.providers.refresh();
        this.broadcast({ type: "providers", providers });
        const next = providers.find((p) => p.id === cmd.providerId);
        if (isInAppSignInCommand(command) && next && next.signedIn === false)
          throw new UserError("Sign-in didn't finish. Try again and complete it in the browser.");
        return { ok: true as const };
      }
      case "providers.runInTerminal": {
        const status = this.providers.status(cmd.providerId);
        if (!status?.supported)
          throw new UserError("This agent isn't supported in this version of Rig.");
        const which = cmd.which ?? "fix";
        const command =
          which === "logout" ? status.logout : which === "signIn" ? status.signIn : status.fix;
        const { isTerminalSetupCommand, openSetupInTerminal } = await import(
          "./providers/install.js"
        );
        if (!isTerminalSetupCommand(command))
          throw new UserError(
            which === "logout"
              ? "Sign-out for this agent isn't available in Terminal from Rig."
              : "This step isn't something Rig can open in Terminal.",
          );
        try {
          await openSetupInTerminal(command);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
        // Signing in: let the next turn try again (it marks the agent again if it still fails).
        if (
          which !== "logout" &&
          command === status.signIn &&
          this.providers.clearSignedOut(cmd.providerId)
        )
          this.broadcast({ type: "providers", providers: this.providers.list() });
        return { ok: true as const };
      }
      case "providers.updateToken": {
        const status = this.providers.status(cmd.providerId);
        if (!status?.tokenUpdate)
          throw new UserError("This agent doesn't support updating a token from Rig.");
        if (
          cmd.providerId === "claude" &&
          status.tokenUpdate.envKey === "AWS_BEARER_TOKEN_BEDROCK"
        ) {
          const { updateClaudeBedrockToken } = await import("./providers/claude.js");
          try {
            await updateClaudeBedrockToken(cmd.token);
          } catch (err) {
            throw new UserError((err as Error).message);
          }
        } else if (cmd.providerId === "claude") {
          const { updateClaudeSettingsEnv } = await import("./providers/claude.js");
          try {
            updateClaudeSettingsEnv(status.tokenUpdate.envKey, cmd.token);
          } catch (err) {
            throw new UserError((err as Error).message);
          }
        } else {
          throw new UserError("Updating tokens for this agent isn't supported yet.");
        }
        const providers = await this.providers.refresh();
        this.broadcast({ type: "providers", providers });
        return providers;
      }
      case "providers.revokeToken": {
        const status = this.providers.status(cmd.providerId);
        if (!status?.tokenUpdate)
          throw new UserError("This agent doesn't support revoking a token from Rig.");
        if (cmd.providerId === "claude") {
          const { clearClaudeSettingsEnv } = await import("./providers/claude.js");
          try {
            clearClaudeSettingsEnv(status.tokenUpdate.envKey);
          } catch (err) {
            throw new UserError((err as Error).message);
          }
        } else {
          throw new UserError("Revoking tokens for this agent isn't supported yet.");
        }
        const providers = await this.providers.refresh();
        this.broadcast({ type: "providers", providers });
        return providers;
      }
      case "providers.readToken": {
        const status = this.providers.status(cmd.providerId);
        if (!status?.tokenUpdate)
          throw new UserError("This agent doesn't support reading a token from Rig.");
        if (cmd.providerId === "claude") {
          const { readClaudeSettingsEnv } = await import("./providers/claude.js");
          return { token: readClaudeSettingsEnv(status.tokenUpdate.envKey) };
        }
        throw new UserError("Reading tokens for this agent isn't supported yet.");
      }
      case "system.check":
        return systemChecks();
      case "thread.delete":
        return this.deleteThread(cmd.threadId);
      case "terminal.open": {
        // One per thread, in the folder its agent works in (its worktree, or the project).
        const cwd = this.gitCwd(cmd.projectId, cmd.threadId);
        const key = cmd.threadId ? `t:${cmd.threadId}` : `p:${cmd.projectId}`;
        try {
          return this.terminals.open(key, cwd, cmd.cols, cmd.rows);
        } catch (err) {
          throw new UserError(`Couldn't start a terminal: ${(err as Error).message}`);
        }
      }
      case "terminal.input":
        return this.terminals.write(cmd.id, cmd.data);
      case "terminal.resize":
        return this.terminals.resize(cmd.id, cmd.cols, cmd.rows);
      case "terminal.close":
        return this.terminals.close(cmd.id);
      case "thread.rename":
        this.requireThread(cmd.threadId);
        return this.emitThread(
          this.store.updateThread(cmd.threadId, { title: cmd.title.trim() }, false),
        );
      case "thread.setArchived": {
        const thread = this.requireThread(cmd.threadId);
        if (cmd.archived === !!thread.archivedAt) return thread;
        if (cmd.archived && this.running.has(cmd.threadId))
          throw new UserError("Stop the agent before archiving this thread");
        return this.emitThread(
          this.store.updateThread(
            cmd.threadId,
            { archivedAt: cmd.archived ? Date.now() : null },
            false,
          ),
        );
      }
      case "thread.search":
        return this.store.searchMessages(cmd.query);
      case "thread.setMode":
        this.requireThread(cmd.threadId);
        return this.emitThread(this.store.updateThread(cmd.threadId, { mode: cmd.mode }));
      case "thread.history":
        this.requireThread(cmd.threadId);
        return this.store.eventsAfter(cmd.threadId, cmd.afterSeq);
      case "secrets.list":
        return this.listSecrets(caller.local);
      case "secrets.reveal": {
        // Values only go to this computer's own window: never to a phone, the web or the relay.
        if (!caller.local)
          throw new UserError("Secret values can only be shown on the computer they're saved on.");
        const e = this.requireVault().get(cmd.id);
        if (!e) throw new UserError("That secret isn't in the vault anymore");
        return { value: e.value };
      }
      case "secrets.create": {
        const scope = this.checkScope(cmd.scope ?? "all");
        const { entry } = this.vaultCall((v) =>
          v.save({
            name: cmd.name,
            service: cmd.service,
            note: cmd.note,
            value: cmd.value,
            scope,
            source: "settings",
          }),
        );
        return toInfo(entry);
      }
      case "secrets.update": {
        const scope = cmd.scope === undefined ? undefined : this.checkScope(cmd.scope);
        return toInfo(
          this.vaultCall((v) =>
            v.update(cmd.id, {
              name: cmd.name,
              service: cmd.service,
              note: cmd.note,
              value: cmd.value,
              scope,
            }),
          ),
        );
      }
      case "secrets.delete":
        return this.vaultCall((v) => v.delete(cmd.id));
      case "turn.send":
        return this.sendTurn(
          cmd.threadId,
          cmd.text,
          cmd.images ?? [],
          cmd.clientId,
          cmd.files ?? [],
        );
      case "project.files":
        return searchFiles(this.gitCwd(cmd.projectId, cmd.threadId), cmd.query);
      case "turn.interrupt":
        this.running.get(cmd.threadId)?.abort.abort();
        return;
      case "approval.respond": {
        const pending = this.running.get(cmd.threadId)?.approvals.get(cmd.approvalId);
        if (!pending) throw new UserError("This approval is no longer pending");
        const option = cmd.optionId
          ? pending.options.find((o) => o.id === cmd.optionId)
          : pending.options.find((o) => o.kind === cmd.decision);
        if (!option || option.kind !== cmd.decision)
          throw new UserError("That choice isn't one of the options for this approval");
        pending.settle({ decision: option.kind, optionId: option.id });
        return;
      }
      case "usage.summary":
        return this.store.usageSummary(cmd.range ?? "30d");
      case "sync.list": {
        const { listExternalSessions } = await import("./sync/index.js");
        return listExternalSessions(new Set(this.store.listSessionIds()), cmd.sources);
      }
      case "sync.import":
        return this.importExternalSessions(cmd.items);
      case "ping":
        return null;
      case "crash.report":
        recordCrash(cmd.source, cmd.message, { stack: cmd.stack, version: cmd.version });
        void flushCrashReports();
        return null;
      case "crashReports.set":
        setCrashConsent(cmd.on);
        return null;
      case "githubApp.status":
        return githubApp.status();
      case "githubApp.connect":
        return githubApp.connect();
      case "githubApp.disconnect":
        return githubApp.disconnect();
      case "githubApp.setCredit":
        return githubApp.setCredit(cmd.on);
      case "pairing.status":
        return this.pairingStatus(caller);
      case "pairing.setEnabled": {
        const before = loadPairing().enabled;
        setPairingEnabled(cmd.enabled);
        applyRelay();
        // Phones off: the ones still connected go now, not at the next restart.
        if (!cmd.enabled) this.disconnectRemote();
        const onLan = this.bindHost !== "127.0.0.1";
        return {
          ...this.pairingStatus(caller),
          restartRequired: cmd.enabled !== onLan || before !== cmd.enabled,
        };
      }
      case "pairing.rotateToken": {
        rotatePairingToken();
        // New relay room: the old relay connection and its phones are gone with it.
        applyRelay();
        // …and phones still connected on the Wi‑Fi go too: the old code must stop working now.
        this.disconnectRemote();
        return this.pairingStatus(caller);
      }
      case "media.get":
        return mediaOverSocket(cmd.url);
      case "local.status":
        return this.local.status();
      case "local.installRuntime":
        try {
          await this.local.installRuntime();
        } catch (err) {
          throw new UserError((err as Error).message);
        }
        this.local.onChangeNow();
        return this.local.status();
      case "local.pull":
        try {
          await this.local.pull(cmd.model);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
        return { ok: true as const };
      case "local.cancel":
        this.local.cancel(cmd.model);
        return { ok: true as const };
      case "local.delete":
        try {
          await this.local.remove(cmd.model);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
        return this.local.status();
      case "local.unload":
        await this.local.unload(cmd.model);
        return { ok: true as const };
      case "system.stats":
        return systemStats();
      case "cleanup.scan":
        return this.cleanup.scan();
      case "cleanup.run":
        return this.cleanup.run(cmd.ids);
      case "system.quit":
        return quitProcesses(cmd.pids, cmd.force === true);
      case "pairing.setRelay": {
        setRelayEnabled(cmd.enabled);
        applyRelay();
        return this.pairingStatus(caller);
      }
      case "pairing.setKeepAwake": {
        setRelayKeepAwake(cmd.keepAwake);
        applyRelay();
        return this.pairingStatus(caller);
      }
      case "account.status":
        return accountStatus();
      case "account.link": {
        const claims = await verifyClerkJwtClaims(cmd.clerkJwt);
        if (!claims) throw new Error("Couldn't confirm that sign-in. Sign in again.");
        const current = loadAccount();
        // Another account is already linked: unlink it first, on purpose, from Settings.
        if (current && current.userId !== claims.userId)
          throw new Error("This computer is linked to another Rig account. Sign out of it first.");
        linkAccount({
          userId: claims.userId,
          email: cmd.email,
          name: cmd.name,
          imageUrl: cmd.imageUrl,
          provider: cmd.provider,
        });
        // Signing in no longer opens this computer to the network: phones connect with the
        // pairing code's keys (on the Wi‑Fi or through the relay), never with the account, so
        // there's nothing for the LAN bind to do until "Allow phones on Wi‑Fi" is turned on.
        return { ...accountStatus(), restartRequired: false };
      }
      case "account.unlink": {
        clearAccount();
        // Whatever came in while the account was linked doesn't stay connected.
        this.disconnectRemote();
        return accountStatus();
      }
      case "account.sessions":
        try {
          return await listAccountSessions(cmd.clerkJwt);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      case "account.revokeSession":
        try {
          return await revokeAccountSession(cmd.clerkJwt, cmd.sessionId);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      case "account.updateProfile":
        try {
          return await updateAccountProfile(cmd.clerkJwt, cmd.firstName, cmd.lastName);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      case "account.setPassword":
        try {
          return await setAccountPassword(cmd.clerkJwt, cmd.password, cmd.signOutOfOtherSessions);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      case "account.delete":
        try {
          return await deleteClerkAccount(cmd.clerkJwt);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      case "host.service": {
        const result = hostService(
          { port: this.port, bindHost: this.bindHost },
          { refresh: cmd.refresh },
        );
        // Push on refresh or first observe after listen — only when status meaningfully changes.
        if (cmd.refresh || this.lastHostStatusFp === null) {
          const fp = hostStatusFingerprint(result.status);
          if (fp !== this.lastHostStatusFp) {
            this.lastHostStatusFp = fp;
            this.broadcast({ type: "host.service.updated", status: result.status });
          }
        }
        return result;
      }
      case "environment.list": {
        const result = await listEnvironments(
          { port: this.port, bindHost: this.bindHost },
          { refresh: cmd.refresh },
        );
        if (cmd.refresh || this.lastEnvironmentsFp === null) {
          const fp = environmentsFingerprint(result.environments);
          if (fp !== this.lastEnvironmentsFp) {
            this.lastEnvironmentsFp = fp;
            this.broadcast({
              type: "environment.updated",
              environments: result.environments,
            });
          }
        }
        return result;
      }
      case "relay.status":
        return await relayStatus({ refresh: cmd.refresh });
      case "relay.register":
        return await relayRegister({ label: cmd.label });
      case "host.daemon":
        return await hostDaemon({ refresh: cmd.refresh });
      case "host.daemon.generate":
        return await hostDaemonGenerate();
      case "host.daemon.install":
        return await hostDaemonInstall({ confirm: cmd.confirm, load: cmd.load });
      case "push.status":
        return pushStatus(this.store, { refresh: cmd.refresh });
      case "push.register":
        try {
          return pushRegister(this.store, { platform: cmd.platform, token: cmd.token });
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      case "push.unregister":
        try {
          return pushUnregister(this.store, { deviceId: cmd.deviceId });
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      case "push.test":
        return pushTest(this.store, { title: cmd.title, body: cmd.body });
      case "threadGroups.list":
        return listThreadGroups(this.store, { refresh: cmd.refresh });
      case "threadGroups.create": {
        try {
          const result = createThreadGroup(this.store, {
            name: cmd.name,
            threadIds: cmd.threadIds,
          });
          this.broadcast({ type: "threadGroups.updated", groups: this.store.listThreadGroups() });
          return result;
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      }
      case "threadGroups.update": {
        try {
          const result = updateThreadGroup(this.store, {
            id: cmd.id,
            name: cmd.name,
            threadIds: cmd.threadIds,
            poppedOut: cmd.poppedOut,
          });
          this.broadcast({ type: "threadGroups.updated", groups: this.store.listThreadGroups() });
          return result;
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      }
      case "threadGroups.delete": {
        try {
          const result = deleteThreadGroup(this.store, { id: cmd.id });
          this.broadcast({ type: "threadGroups.updated", groups: this.store.listThreadGroups() });
          return result;
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      }
      case "thread.popOut": {
        try {
          const result = threadPopOut(this.store, {
            threadId: cmd.threadId,
            groupId: cmd.groupId,
          });
          if (result.groupId) {
            this.broadcast({ type: "threadGroups.updated", groups: this.store.listThreadGroups() });
          }
          return result;
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      }
      case "browser.preview": {
        try {
          const result = await browserPreview({ url: cmd.url, threadId: cmd.threadId });
          this.broadcast({ type: "browser.preview.updated", sessions: result.sessions });
          return result;
        } catch (err) {
          // Soft-fail: never surface a crash for preview.
          void err;
          return {
            sessions: [],
            opened: false,
            url: cmd.url?.trim() || "http://127.0.0.1:3000/",
            implemented: true as const,
          };
        }
      }
      case "devices.list":
        return await listDevices({ refresh: cmd.refresh });
      case "workflows.list":
        return listWorkflows({ refresh: cmd.refresh });
      case "dictation.status":
        return dictationStatus();
      case "forge.list": {
        const cwd = cmd.projectId ? this.requireProject(cmd.projectId).path : undefined;
        return listForges({ cwd, projectId: cmd.projectId, refresh: cmd.refresh });
      }
      case "issues.list": {
        const cwd = cmd.projectId ? this.requireProject(cmd.projectId).path : undefined;
        return listIssues({ cwd, projectId: cmd.projectId, query: cmd.query });
      }
      case "tracker.board":
        return this.withTracker(() => trackerBoard(cmd.tracker, undefined, cmd.assignee));
      case "tracker.statuses":
        return this.withTracker(() => trackerStatuses(cmd.tracker, cmd.issueId));
      case "tracker.setStatus":
        return this.withTracker(() => trackerSetStatus(cmd.tracker, cmd.issueId, cmd.statusId));
      case "issues.status":
        return getIssueTrackersStatus();
      case "skills.list":
        return this.skills.list(this.skillsProject(cmd.projectId));
      case "skills.available":
        return availableSkills(this.gitCwd(cmd.projectId, cmd.threadId), homedir()).map(
          ({ name, description, scope }) => ({ name, description, scope }),
        );
      case "skills.set": {
        const project = this.skillsProject(cmd.projectId);
        const problems = await this.skills.set(cmd.skillId, cmd.on, project);
        return this.skills.list(project, problems);
      }
      case "skills.update": {
        const project = this.skillsProject(cmd.projectId);
        return this.skills.list(project, await this.skills.updateProject(project as string));
      }
      case "news.get":
        return getNews({ refresh: cmd.refresh, platforms: cmd.platforms });
      case "events.get":
        return getEvents({ category: cmd.category, near: cmd.near, refresh: cmd.refresh });
      case "slack.status":
        return { ...slackStatus(), manifestUrl: slackManifestUrl() };
      case "slack.connect":
        return this.withSlack(async () => ({
          ...(await slackConnect(cmd.token)),
          manifestUrl: slackManifestUrl(),
        }));
      case "slack.disconnect":
        return { ...slackDisconnect(), manifestUrl: slackManifestUrl() };
      case "slack.channels":
        return this.withSlack(() => slackChannels());
      case "slack.history":
        return this.withSlack(() =>
          slackHistory(cmd.channel, { threadTs: cmd.threadTs, limit: cmd.limit }),
        );
      case "slack.search":
        return this.withSlack(() => slackSearch(cmd.query));
      case "slack.file":
        return this.withSlack(() => slackFile(cmd.url));
      case "slack.mentions":
        return this.withSlack(() => slackMentions(cmd.refresh));
      case "slack.post":
        return this.withSlack(() => slackPost(cmd.channel, cmd.text, cmd.threadTs));
      case "issues.configure":
        return configureIssueTrackers({
          linearApiKey: cmd.linearApiKey,
          jiraBaseUrl: cmd.jiraBaseUrl,
          jiraEmail: cmd.jiraEmail,
          jiraApiToken: cmd.jiraApiToken,
          bitbucketUser: cmd.bitbucketUser,
          bitbucketApiToken: cmd.bitbucketApiToken,
        });
      case "prStack.list": {
        const cwd = cmd.projectId ? this.requireProject(cmd.projectId).path : undefined;
        return listPrStacks({ cwd, projectId: cmd.projectId, threadId: cmd.threadId });
      }
      case "repos.list":
        return listRepos({
          refresh: cmd.refresh,
          projects: this.store.listProjects().map((p) => ({
            id: p.id,
            name: p.name,
            path: p.path,
          })),
        });
      case "apps.list":
        return appsState();
      case "apps.add": {
        const state = await addApp(cmd.app, cmd.fields);
        this.broadcast({ type: "apps.changed" });
        return state;
      }
      case "apps.remove": {
        const state = removeApp(cmd.app);
        this.broadcast({ type: "apps.changed" });
        return state;
      }
      case "apps.signIn":
        return signInApp(cmd.app, () => this.broadcast({ type: "apps.changed" }));
      case "apps.view":
        return appView(cmd.app, cmd.view, { query: cmd.query, parent: cmd.parent });
      case "apps.context":
        return appContext(cmd.app, cmd.id);
      case "apps.action":
        return appAction(cmd.app, cmd.action, cmd.id, cmd.input);
      case "integrations.detect": {
        const cwd = cmd.projectId ? this.requireProject(cmd.projectId).path : undefined;
        return detectIntegrations({
          cwd,
          projectId: cmd.projectId,
          refresh: cmd.refresh,
        });
      }
    }
  }

  private pairingStatus(caller: { local: boolean; via?: "local" | "lan" | "relay" }) {
    const audience = caller.local ? "local" : caller.via ? "paired" : "none";
    const status = readPairingStatus(this.port, audience);
    const onLan = this.bindHost !== "127.0.0.1";
    return {
      ...status,
      restartRequired: status.enabled !== onLan,
    };
  }

  isRunning(threadId: string) {
    return this.running.has(threadId);
  }

  /** Aborts every running turn and waits briefly for them to settle (dev reload must not hang). */
  async shutdown() {
    this.terminals.shutdown();
    this.local.stop();
    stopKeepAwake();
    const turns = [...this.running.values()];
    for (const t of turns) t.abort.abort();
    if (turns.length) {
      await Promise.race([
        Promise.allSettled(turns.map((t) => t.done)),
        new Promise<void>((r) => {
          const t = setTimeout(r, 300);
          t.unref?.();
        }),
      ]);
    }
    await Promise.race([
      this.providers.shutdown(),
      new Promise<void>((r) => {
        const t = setTimeout(r, 200);
        t.unref?.();
      }),
    ]);
  }

  // ---------- internals ----------

  /** Attach foreign sessions: ensure project exists, create thread with sessionId for resume. */
  private async importExternalSessions(
    items: {
      source: string;
      provider: Thread["provider"];
      cwd: string;
      sessionId: string | null;
      title?: string;
    }[],
  ) {
    let projectsAdded = 0;
    let threadsAdded = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (const item of items) {
      try {
        this.requireUsableProvider(item.provider);
        if (item.sessionId) {
          const existing = this.store.findThreadBySessionId(item.sessionId);
          if (existing) {
            // Re-sync replaces the Rig thread so role/history fixes apply (session id stays).
            await this.deleteThread(existing.id);
          }
        }
        let resolved = item.cwd;
        try {
          resolved = realpathSync(item.cwd);
        } catch {
          /* keep typed path; addProject will validate */
        }
        const existed = !!this.store.findProjectByPath(resolved);
        const project = this.addProject(item.cwd, false);
        if (!existed) projectsAdded += 1;

        // Project-only rows (no foreign session): just ensure the folder is in Rig.
        if (!item.sessionId) {
          if (existed) skipped += 1;
          continue;
        }

        const thread = this.store.createThread(project.id, item.provider, null);
        const title = item.title?.trim();
        const patch: Parameters<Store["updateThread"]>[1] = {
          sessionId: item.sessionId,
        };
        if (title) patch.title = title.slice(0, 200);
        const updated = this.store.updateThread(thread.id, patch, false);
        this.broadcast({ type: "thread.upserted", thread: updated });
        this.append(updated.id, {
          type: "session.init",
          sessionId: item.sessionId,
          model: "",
        });
        const history = loadImportedHistory(item.source as SyncSource, item.sessionId);
        for (const body of history) this.append(updated.id, body);
        this.append(updated.id, {
          type: "notice",
          level: "info",
          text: `Imported from ${item.source} (${historyCountLabel(history)}). The next message resumes the same session.`,
        });
        threadsAdded += 1;
      } catch (e) {
        errors.push(`${item.cwd}: ${(e as Error).message}`);
      }
    }

    return { projectsAdded, threadsAdded, skipped, errors };
  }

  private addProject(rawPath: string, create = false) {
    const typed = rawPath.trim();
    if (!typed) throw new UserError("Pick a folder or paste its full path");
    // Expand ~; resolve relative names from the home directory — not the server's cwd
    // (often apps/server in dev), which made short names like "cursor" look like
    // .../apps/server/cursor and fail with a confusing "not found".
    const expanded = typed.replace(/^~(?=$|\/)/, homedir());
    let path = isAbsolute(expanded) ? resolve(expanded) : resolve(homedir(), expanded);
    let isDir = false;
    try {
      isDir = statSync(path).isDirectory();
    } catch {}
    if (!isDir) {
      if (!create) {
        const hint = isAbsolute(expanded)
          ? path
          : `${path} (from "${typed}" — paste a full path like ~/Documents/my-app, or create a new folder)`;
        throw new UserError(`Folder not found: ${hint}`);
      }
      try {
        mkdirSync(path, { recursive: true });
      } catch (e) {
        throw new UserError(`Couldn't create folder ${path}: ${(e as Error).message}`);
      }
    }
    // macOS can let Rig see a folder but not read inside it (Desktop, Documents, Downloads,
    // external drives) until the user allows it in System Settings.
    try {
      readdirSync(path);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES")
        throw new UserError(`macOS isn't letting Rig read ${path}`, "folder-access");
      throw e;
    }
    // Use the real path (e.g. /tmp → /private/tmp on macOS) so it matches the paths the agent reports.
    path = realpathSync(path);
    const existing = this.store.findProjectByPath(path);
    if (existing) return existing;
    const project = this.store.addProject(basename(path) || path, path);
    this.broadcast({ type: "project.upserted", project });
    return project;
  }

  /** Returns a note when the thread's worktree had to be kept (uncommitted changes). */
  private async deleteThread(threadId: string): Promise<{ note: string | null }> {
    // Its shell runs in the worktree about to be removed.
    this.terminals.close(`t:${threadId}`);
    const run = this.running.get(threadId);
    if (run) {
      run.abort.abort();
      await run.done;
    }
    const thread = this.store.getThread(threadId);
    const project = thread && this.store.getProject(thread.projectId);
    this.store.deleteThread(threadId);
    this.broadcast({ type: "thread.removed", threadId });
    let note: string | null = null;
    // A branch shares its source thread's worktree: keep it while another thread uses it.
    const shared =
      thread?.worktree &&
      this.store.listThreads().some((t) => t.worktree?.path === thread.worktree?.path);
    if (thread?.worktree && project && !shared)
      note = await removeWorktree(project.path, thread.worktree).catch(
        (e: Error) => `Couldn't remove the worktree at ${thread.worktree?.path}: ${e.message}`,
      );
    return { note };
  }

  /** Folder that Git commands for this project (and optional thread) should run in. */
  private requireCloud(): CloudManager {
    if (!this.cloud)
      throw new UserError("This is a cloud computer: manage it from Rig on your own computer.");
    return this.cloud;
  }

  private gitCwd(projectId: string, threadId?: string) {
    const project = this.requireProject(projectId);
    if (!threadId) return project.path;
    const t = this.requireThread(threadId);
    if (t.projectId !== projectId) throw new UserError("Thread is not in this project");
    return t.worktree?.path ?? project.path;
  }

  /** Status of the project folder or a thread's worktree (with how its branch compares to base). */
  private async status(projectId: string, threadId?: string) {
    const cwd = this.gitCwd(projectId, threadId);
    // Changes / worktree flows need a repo — init quietly if the folder isn't one yet.
    let status = await gitStatus(cwd);
    if (!status.isRepo) status = await this.withGit(() => ensureGitRepo(cwd));
    const wt = threadId ? this.store.getThread(threadId)?.worktree : null;
    if (!wt || !status.isRepo) return status;
    const cmp = wt.baseBranch ? await compareBranches(cwd, wt.baseBranch, wt.branch) : null;
    return {
      ...status,
      worktree: {
        branch: wt.branch,
        base: cmp ? wt.baseBranch : null,
        ahead: cmp?.ahead ?? 0,
        behind: cmp?.behind ?? 0,
      },
    };
  }

  /** Runs Git write operations on one repository (and its worktrees) one at a time. */
  private locks = new Map<string, Promise<unknown>>();
  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.locks.set(key, next);
    void next
      .catch(() => {})
      .finally(() => {
        if (this.locks.get(key) === next) this.locks.delete(key);
      });
    return next;
  }

  /** Throws while an agent is working in `cwd` (a worktree, or the shared project folder). */
  private requireIdleFolder(projectId: string, cwd: string, doing: string) {
    const project = this.requireProject(projectId);
    const busy = this.store
      .listThreads()
      .some(
        (t) =>
          t.projectId === projectId &&
          this.running.has(t.id) &&
          (t.worktree?.path ?? project.path) === cwd,
      );
    if (busy)
      throw new UserError(
        `An agent is working in ${cwd === project.path ? "the project folder" : "this worktree"}. Wait for it to finish before ${doing}.`,
      );
  }

  private requireWorktree(threadId: string) {
    const thread = this.requireThread(threadId);
    const project = this.requireProject(thread.projectId);
    if (!thread.worktree) throw new UserError("This thread doesn't have its own worktree");
    return { thread, project, wt: thread.worktree };
  }

  private async setWorktree(threadId: string, enabled: boolean) {
    const thread = this.requireThread(threadId);
    const project = this.requireProject(thread.projectId);
    if (enabled === !!thread.worktree) return thread;
    if (thread.lastSeq > 0 || this.running.has(threadId))
      throw new UserError(
        "A thread's worktree can only be changed before its first message. Start a new thread instead.",
      );
    if (enabled) {
      const name = `${slugify(project.name, 24)}-${threadId.slice(0, 8)}`;
      const wt = await this.serial(project.path, () =>
        this.withGit(() => createWorktree(project.path, this.worktreeRoot, name)),
      );
      return this.emitThread(this.store.setWorktree(threadId, wt));
    }
    const kept = await this.withGit(() =>
      removeWorktree(project.path, thread.worktree as NonNullable<Thread["worktree"]>),
    );
    if (kept) throw new UserError(kept);
    return this.emitThread(this.store.setWorktree(threadId, null));
  }

  private requireProject(id: string) {
    const p = this.store.getProject(id);
    if (!p) throw new UserError("Project not found");
    return p;
  }

  /** Turns Git failures into user-facing errors. */
  private async withGit<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof GitError) throw new UserError(e.message);
      throw e;
    }
  }

  private async withSlack<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof SlackError) throw new UserError(e.message);
      throw e;
    }
  }

  /** Turns Linear / Jira failures into user-facing errors. */
  private async withTracker<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof TrackerError) throw new UserError(e.message);
      throw e;
    }
  }

  /** Rejects providers Rig can't run, or that are known to be missing or signed out. */
  private requireUsableProvider(id: Thread["provider"]) {
    // Not the signed-out mark a failed turn leaves: after signing in, sending again must work.
    const status = this.providers.detected(id);
    const name = status?.name ?? id;
    if (!this.providers.adapter(id))
      throw new UserError(`${name} isn't supported in this version of Rig yet`);
    if (status && !status.ready && (!status.installed || status.signedIn === false))
      throw new UserError(
        `${name}: ${status.detail ?? "not available"}${status.fix ? `. Fix: ${status.fix}` : ""}`,
      );
  }

  private requireThread(id: string): Thread {
    const t = this.store.getThread(id);
    if (!t) throw new UserError("Thread not found");
    return t;
  }

  private emitThread(thread: Thread) {
    this.broadcast({ type: "thread.upserted", thread });
    return thread;
  }

  /**
   * A new thread that continues from the end of the turn holding `seq`. The agent forks its own
   * session there, so the next message goes on from that point without re-sending anything.
   * The branch shows the conversation so far and works in the same folder (or worktree).
   */
  private async branchThread(threadId: string, seq: number) {
    const from = this.requireThread(threadId);
    const project = this.requireProject(from.projectId);
    const adapter = this.providers.adapter(from.provider);
    if (!adapter?.fork)
      throw new UserError(`${adapter?.name ?? "This agent"} can't branch a conversation yet.`);
    if (!from.sessionId) throw new UserError("There's nothing to branch from yet.");
    const events = this.store.eventsAfter(threadId, 0);
    const end = events.find((e) => e.seq >= seq && e.type === "turn.completed");
    const turnRef = end?.type === "turn.completed" ? end.turnRef : undefined;
    if (!end || !turnRef)
      throw new UserError(
        "This reply can't be branched from. Replies from before this version, and turns that stopped early, have no branch point.",
      );
    const cwd = from.worktree?.path ?? project.path;
    let sessionId: string;
    try {
      sessionId = await adapter.fork({ cwd, sessionId: from.sessionId, turnRef });
    } catch (e) {
      throw new UserError(`Couldn't branch the conversation: ${(e as Error).message}`);
    }
    const created = this.store.createThread(
      from.projectId,
      from.provider,
      from.model,
      from.id,
      from.saveTokens,
    );
    if (from.worktree) this.store.setWorktree(created.id, from.worktree);
    this.store.updateThread(
      created.id,
      { sessionId, mode: from.mode, title: `${from.title} (branch)`.slice(0, 200) },
      false,
    );
    for (const e of events) {
      if (e.seq > end.seq) break;
      const { seq: _seq, threadId: _t, createdAt, ...body } = e;
      // The copy shows the turn's time, not its cost: that was spent in the original thread.
      const copy =
        body.type === "turn.completed"
          ? {
              type: body.type,
              outcome: body.outcome,
              message: body.message,
              durationMs: body.durationMs,
              turnRef: body.turnRef,
            }
          : body;
      this.store.appendEvent(created.id, copy as EventBody, createdAt);
    }
    this.store.appendEvent(created.id, {
      type: "notice",
      level: "info",
      text: `Branched from "${from.title}" after this reply. Your next message continues ${adapter.name}'s own session from here, so the conversation isn't sent again.`,
    });
    return this.emitThread(this.store.getThread(created.id) as Thread);
  }

  /** Asks for a handoff summary in the thread, then starts a new thread on the same agent from it. */
  private async freshStart(threadId: string) {
    const from = this.requireThread(threadId);
    if (this.running.has(threadId)) throw new UserError("Wait for the agent to finish first.");
    const before = from.lastSeq;
    this.sendTurn(threadId, FRESH_START_PROMPT, []);
    await this.running.get(threadId)?.done;
    const summary = this.store
      .eventsAfter(threadId, before)
      .flatMap((e) => (e.type === "assistant.text" ? [e.text] : []))
      .join("\n\n")
      .trim();
    if (!summary) throw new UserError("The agent didn't write a summary, so nothing was started.");
    const created = this.store.createThread(
      from.projectId,
      from.provider,
      from.model,
      from.id,
      from.saveTokens,
    );
    if (from.worktree) this.store.setWorktree(created.id, from.worktree);
    this.store.updateThread(
      created.id,
      { mode: from.mode, title: `${from.title} (continued)`.slice(0, 200) },
      false,
    );
    this.store.appendEvent(created.id, {
      type: "notice",
      level: "info",
      text: `Started fresh from "${from.title}" with the summary below as the first message. The full conversation stays in the old thread.`,
    });
    const captured = this.captureSecrets(summary.slice(0, 20_000));
    this.store.appendEvent(created.id, {
      type: "user.message",
      text: captured.text,
      ...(captured.refs.length ? { secrets: captured.refs } : {}),
    });
    return this.emitThread(this.store.getThread(created.id) as Thread);
  }

  // ── Secrets vault ──────────────────────────────────────────────────────────────────────

  /** The Rig project a folder belongs to: a project, or a thread's worktree. */
  projectIdForCwd(cwd: string): string | null {
    let at: string;
    try {
      at = realPath(cwd);
    } catch {
      return null;
    }
    let best: { id: string; len: number } | null = null;
    const consider = (dir: string, id: string) => {
      const root = realPath(dir);
      if (insideRoot(at, root) && (!best || root.length > best.len))
        best = { id, len: root.length };
    };
    for (const p of this.store.listProjects()) consider(p.path, p.id);
    for (const t of this.store.listThreads())
      if (t.worktree) consider(t.worktree.path, t.projectId);
    return (best as { id: string } | null)?.id ?? null;
  }

  private requireVault() {
    const v = vault();
    if (!v) throw new UserError("Rig's secrets vault isn't available here");
    return v;
  }

  /** Runs a vault change, turning its errors (bad name, can't open) into messages for the person. */
  private vaultCall<T>(fn: (v: NonNullable<ReturnType<typeof vault>>) => T): T {
    const v = this.requireVault();
    try {
      return fn(v);
    } catch (err) {
      throw new UserError((err as Error).message);
    }
  }

  /** Projects named in a scope must exist (so a phone can't save scopes for made-up ids). */
  private checkScope(scope: "all" | string[]): "all" | string[] {
    if (scope === "all") return scope;
    const ids = [...new Set(scope)];
    for (const id of ids) this.requireProject(id);
    if (!ids.length) throw new UserError("Pick at least one project, or all projects");
    return ids;
  }

  private listSecrets(local: boolean): SecretsList {
    const v = vault();
    if (!v)
      return {
        secrets: [],
        backend: null,
        storage: "The vault isn't available here.",
        error: null,
        canReveal: false,
      };
    const status = v.status();
    let secrets: SecretsList["secrets"] = [];
    try {
      secrets = v.info();
    } catch {}
    return {
      secrets,
      backend: status.backend,
      storage: status.label,
      error: status.error,
      canReveal: local,
    };
  }

  /**
   * Takes the keys out of something the person wrote and saves them in the vault. Returns the
   * text with `$NAME` in their place, what was saved, and a note for the agent (not shown).
   */
  captureSecrets(text: string): { text: string; refs: SecretRef[]; note: string; error?: string } {
    const found = detectSecrets(text);
    const v = vault();
    if (!found.length || !v) return { text, refs: [], note: "" };
    const saved: { entry: VaultEntry; value: string }[] = [];
    try {
      for (const f of found) {
        // The same value twice in one message is one secret.
        if (saved.some((s) => s.value === f.value)) continue;
        let name: string;
        try {
          name = normalizeName(f.name);
        } catch {
          name = "SECRET";
        }
        const { entry } = v.save({
          name,
          service: f.service,
          note: f.note ?? "",
          value: f.value,
          scope: "all",
          source: "chat",
        });
        saved.push({ entry, value: f.value });
      }
    } catch (err) {
      // The vault can't be opened (Keychain locked): the message is masked as before.
      console.error("[rig] couldn't save a secret from chat:", (err as Error).message);
      if (!saved.length)
        return {
          text,
          refs: [],
          note: "",
          error: `Rig couldn't save the key in this message to its vault, so it's hidden in the thread instead. ${(err as Error).message}`,
        };
    }
    const out = replaceSecrets(
      text,
      saved.map((s) => ({ value: s.value, name: s.entry.name })),
    );
    const refs = saved.map((s) => ({
      id: s.entry.id,
      name: s.entry.name,
      service: s.entry.service,
    }));
    const list = refs.map((r) => `${r.name} (${r.service})`).join(", ");
    const inEnv = saved.filter((s) => !heldFromEnv(s.entry.name)).map((s) => `$${s.entry.name}`);
    const held = saved.filter((s) => heldFromEnv(s.entry.name)).map((s) => s.entry.name);
    const note = [
      `Rig saved ${list} in its vault on this computer.`,
      inEnv.length
        ? `${inEnv.length === 1 ? "It's" : "They're"} set in your environment as ${inEnv.join(", ")}: use ${inEnv.length === 1 ? "it" : "them"} by name and never print the value.`
        : "",
      held.length
        ? `${held.join(", ")} ${held.length === 1 ? "isn't" : "aren't"} set in your environment because it would change how agents sign in: use $(rig-secret get NAME) in the one command that needs it.`
        : "",
      "If a variable isn't set (a long-running agent started before it was saved), `$(rig-secret get NAME)` gives the value.",
    ]
      .filter(Boolean)
      .join(" ");
    return { text: out, refs, note: `\n\n<rig-secrets>\n${note}\n</rig-secrets>` };
  }

  /** "Saved X to Secrets" in the thread, linking to Settings; or why it couldn't be. */
  private noteSaved(threadId: string, captured: { refs: SecretRef[]; error?: string }) {
    if (captured.error)
      this.append(threadId, { type: "notice", level: "warning", text: captured.error });
    if (!captured.refs.length) return;
    this.append(threadId, {
      type: "notice",
      level: "info",
      text: `Saved ${captured.refs.map((r) => r.name).join(", ")} to Secrets. Agents use ${captured.refs.length === 1 ? "it" : "them"} by name; the key itself isn't in the thread or sent to the model.`,
      secrets: captured.refs,
    });
  }

  /** Per thread, the session and secret names the agent was last told about. */
  private secretsNoted = new Map<string, { session: string | null; names: string }>();

  /**
   * Tells the agent which saved secrets it can use, by name: once per session, and again when
   * the list changes. Never values.
   */
  private secretsNote(thread: Thread, cwd: string, prompt: string) {
    const v = vault();
    if (!v?.exists) return prompt;
    const entries = v.inScope(this.projectIdForCwd(cwd));
    const names = entries
      .map((e) => e.name)
      .sort()
      .join(",");
    const last = this.secretsNoted.get(thread.id);
    this.secretsNoted.set(thread.id, { session: thread.sessionId, names });
    if (!names) return prompt;
    const sameSession = last && (last.session === thread.sessionId || last.session === null);
    if (sameSession && last.names === names) return prompt;
    const shown = entries.slice(0, 60);
    const list = shown
      .map((e) => `${e.name} (${e.service}${heldFromEnv(e.name) ? ", via rig-secret only" : ""})`)
      .join(", ");
    const more = entries.length > shown.length ? ` and ${entries.length - shown.length} more` : "";
    return `<rig-secrets>\nSecrets the user saved in Rig, set in your environment by name: ${list}${more}. Use them as $NAME in commands and config, never print or echo their values, and don't write them into files that get committed. \`rig-secret list\` lists them, \`$(rig-secret get NAME)\` gives one when it isn't in the environment, and \`printf %s "$VALUE" | rig-secret set NAME --service S\` saves a new token you create.\n</rig-secrets>\n\n${prompt}`;
  }

  /**
   * `rig-secret` (agents, through http.ts): what an agent in `cwd` may do. `root` is the folder
   * its key is bound to (null: the launch key, for agents serving many projects).
   */
  agentSecrets(req: {
    op: string;
    cwd: string;
    root: string | null;
    name?: string;
    value?: string;
    service?: string;
    note?: string;
    /** "powershell": `env` prints `$env:NAME = '…'` lines. */
    shell?: string;
  }): { status: number; body: string } {
    const v = vault();
    if (!v) return { status: 404, body: "Rig's vault isn't available" };
    // An agent bound to one folder can't name another project's folder.
    if (req.root !== null && (!req.cwd || !insideRoot(req.cwd, req.root)))
      return { status: 403, body: "Not in the folder this agent was started in" };
    const projectId = req.cwd ? this.projectIdForCwd(req.cwd) : null;
    const allowed = () => {
      try {
        return v
          .all()
          .filter((e) => e.scope === "all" || (projectId !== null && e.scope.includes(projectId)));
      } catch (err) {
        throw Object.assign(new Error((err as Error).message), { status: 503 });
      }
    };
    try {
      switch (req.op) {
        case "list":
          return {
            status: 200,
            body: allowed()
              .map(
                (e) => `${e.name}\t${e.service}${e.note ? `\t${e.note.replace(/\s+/g, " ")}` : ""}`,
              )
              .join("\n"),
          };
        case "get": {
          const e = allowed().find((x) => x.name === req.name);
          if (!e)
            return { status: 404, body: `No secret called ${req.name ?? ""} for this project` };
          v.touch([e.id]);
          return { status: 200, body: e.value };
        }
        case "env":
          return {
            status: 200,
            body: allowed()
              .map((e) =>
                req.shell === "powershell"
                  ? `$env:${e.name} = '${e.value.replace(/'/g, "''")}'`
                  : `export ${e.name}='${e.value.replace(/'/g, `'\\''`)}'`,
              )
              .join("\n"),
          };
        case "set": {
          const value = (req.value ?? "").replace(/\r?\n$/, "");
          if (!value) return { status: 400, body: "No value on stdin" };
          if (value.length > 64_000) return { status: 400, body: "That value is too long" };
          let name: string;
          try {
            name = normalizeName(req.name ?? "");
          } catch (err) {
            return { status: 400, body: (err as Error).message };
          }
          const existing = allowed().find((x) => x.name === name);
          // Setting a name the agent can see replaces its value (a rotated token).
          const entry = existing
            ? v.update(existing.id, {
                value,
                ...(req.service ? { service: req.service } : {}),
                ...(req.note ? { note: req.note } : {}),
              })
            : v.save({
                name,
                service: req.service || "Other",
                note: req.note,
                value,
                scope: projectId ? [projectId] : "all",
                source: "agent",
              }).entry;
          console.log(
            `[rig-secret] saved ${entry.name} (${projectId ? "this project" : "all projects"})`,
          );
          return { status: 200, body: entry.name };
        }
        default:
          return { status: 400, body: "Unknown command" };
      }
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      return { status, body: (err as Error).message };
    }
  }

  private append(threadId: string, raw: EventBody) {
    // Keys an agent printed or read are never shown, saved or synced.
    const body = maskSecrets(raw);
    const event = this.store.appendEvent(threadId, body);
    this.broadcast({ type: "event", event });
    if (body.type === "turn.completed" || body.type === "user.message") {
      const projectId = this.store.getThread(threadId)?.projectId;
      if (projectId) this.cloud?.noteChange(projectId);
    }
    return event;
  }

  private sendTurn(
    threadId: string,
    rawText: string,
    uploads: ImageUpload[],
    clientId?: string,
    fileUploads: FileUpload[] = [],
  ) {
    if (!rawText.trim() && !uploads.length && !fileUploads.length)
      throw new UserError("The message is empty");
    const thread = this.requireThread(threadId);
    // The phone sends again what it didn't hear back about; once is enough.
    if (
      clientId &&
      this.store
        .eventsAfter(threadId, Math.max(0, thread.lastSeq - 200))
        .some((e) => e.type === "user.message" && e.clientId === clientId)
    )
      return;
    const project = this.store.getProject(thread.projectId);
    if (!project) throw new UserError("Project not found");
    if (this.running.has(threadId)) throw new UserError("A turn is already running in this thread");
    this.requireUsableProvider(thread.provider);
    const adapter = this.providers.adapter(thread.provider);
    if (!adapter) throw new UserError(`${thread.provider} isn't supported in this version of Rig`);
    if (this.running.size >= this.maxRunning)
      throw new UserError(
        `${this.running.size} turns are already running. Wait for one to finish, or stop one.`,
      );

    // A handoff or fresh start seeds the thread with a summary before any turn: the agent hasn't
    // seen it, so it goes in front of the first message.
    const seeded =
      thread.sessionId || thread.lastSeq === 0 ? [] : this.store.eventsAfter(threadId, 0);
    const seed = seeded.some((e) => e.type === "turn.started")
      ? ""
      : seeded
          .flatMap((e) => (e.type === "user.message" && e.text.trim() ? [e.text.trim()] : []))
          .join("\n\n");

    // Keys in the message go to the vault before anything is saved or sent: the thread and the
    // agent only ever see `$NAME`, so the key survives restarts, compaction and handoffs.
    const captured = this.captureSecrets(rawText);
    const text = captured.text;

    let saved: ReturnType<typeof saveImages>;
    let savedFiles: ReturnType<typeof saveFiles>;
    try {
      // Documents first: they're the ones that can be refused (wrong contents), and a refused
      // message shouldn't leave its images saved.
      savedFiles = saveFiles(fileUploads);
      saved = saveImages(uploads);
    } catch (err) {
      throw new UserError((err as Error).message);
    }
    this.append(threadId, {
      type: "user.message",
      text,
      ...(saved.refs.length ? { images: saved.refs } : {}),
      ...(savedFiles.refs.length ? { files: savedFiles.refs } : {}),
      ...(captured.refs.length ? { secrets: captured.refs } : {}),
      ...(clientId ? { clientId } : {}),
    });
    this.noteSaved(threadId, captured);
    const images = saved.paths.map((path, i) => ({
      path,
      mediaType: saved.refs[i]?.mediaType ?? "image/png",
    }));
    const title =
      thread.title === DEFAULT_TITLE
        ? shortTitle(text) ||
          (images.length
            ? "Image"
            : savedFiles.refs[0]
              ? shortTitle(savedFiles.refs[0].name) || "File"
              : DEFAULT_TITLE)
        : thread.title;
    const carried = this.cloudRuntime?.promptPrefix(thread) ?? "";
    this.startTurn(
      adapter,
      thread,
      thread.worktree?.path ?? project.path,
      carried +
        (seed
          ? `Context carried over from an earlier conversation:\n\n${seed}\n\n---\n\n${text}`
          : text) +
        attachedFilesNote(savedFiles.paths) +
        captured.note +
        skillMentionsNote(text, availableSkills(thread.worktree?.path ?? project.path, homedir())),
      images,
      title,
      false,
    );
  }

  private startTurn(
    adapter: NonNullable<ReturnType<ProviderRegistry["adapter"]>>,
    thread: Thread,
    cwd: string,
    prompt: string,
    images: TurnInput["images"],
    title: string,
    followUp: boolean,
  ) {
    const threadId = thread.id;
    this.append(threadId, { type: "turn.started" });
    // Writing in an archived thread brings it back to the list.
    this.emitThread(
      this.store.updateThread(threadId, { status: "running", title, archivedAt: null }),
    );
    const turn: RunningTurn = {
      abort: new AbortController(),
      approvals: new Map(),
      done: Promise.resolve(),
      stalled: false,
      startedAt: Date.now(),
    };
    this.running.set(threadId, turn);
    setRunningTurns(this.running.size);
    turn.done = this.runTurn(adapter, threadId, cwd, prompt, images, thread, turn, followUp);
  }

  /**
   * The agent started replying by itself in an idle thread: background work it started (agents,
   * a test run) finished and it's reporting back, as it would in a terminal. Shown as a turn.
   */
  private followUp(provider: ProviderId, sessionId: string) {
    const thread = this.store.findThreadBySessionId(sessionId);
    if (!thread || thread.provider !== provider || this.running.has(thread.id)) return;
    const project = this.store.getProject(thread.projectId);
    const adapter = this.providers.adapter(provider);
    if (!project || !adapter) return;
    this.startTurn(
      adapter,
      thread,
      thread.worktree?.path ?? project.path,
      "",
      [],
      thread.title,
      true,
    );
  }

  /** The agent's background tasks changed: the thread shows it's still working, or not. */
  private background(provider: ProviderId, sessionId: string, tasks: number) {
    const thread = this.store.findThreadBySessionId(sessionId);
    if (!thread || thread.provider !== provider) return;
    this.store.setBackground(thread.id, tasks);
    const updated = this.store.getThread(thread.id);
    if (updated) this.broadcast({ type: "thread.upserted", thread: updated });
  }

  private skillsProject(projectId: string | undefined): string | undefined {
    return projectId ? this.requireProject(projectId).path : undefined;
  }

  /** Per thread, the session and skills list the agent was last told about. */
  private skillsNoted = new Map<string, { session: string | null; note: string }>();

  /**
   * Agents that don't read skill folders get the list of skills that are on in front of the
   * message: once per session, and again when the list changes.
   */
  private skillsNote(thread: Thread, cwd: string, prompt: string) {
    if (NATIVE_SKILLS.has(thread.provider)) return prompt;
    let note: string | null;
    try {
      note = this.skills.note(cwd);
    } catch {
      return prompt;
    }
    const last = this.skillsNoted.get(thread.id);
    if (!note) {
      this.skillsNoted.delete(thread.id);
      return prompt;
    }
    const sameSession = last && (last.session === thread.sessionId || last.session === null);
    this.skillsNoted.set(thread.id, { session: thread.sessionId, note });
    if (sameSession && last.note === note) return prompt;
    return `<rig-skills>\n${note}\n</rig-skills>\n\n${prompt}`;
  }

  /** Per thread, the session that already got the token saver note (null: its first turn). */
  private saverNoted = new Map<string, string | null>();

  /**
   * Claude and Codex take the saver's instructions separately. Other agents get them once per
   * session in front of the message, which then stays in their context.
   */
  private saverNote(thread: Thread, prompt: string) {
    if (!thread.saveTokens || thread.provider === "claude" || thread.provider === "codex")
      return prompt;
    const noted = this.saverNoted.get(thread.id);
    if (noted !== undefined && (noted === thread.sessionId || noted === null)) {
      this.saverNoted.set(thread.id, thread.sessionId);
      return prompt;
    }
    this.saverNoted.set(thread.id, thread.sessionId);
    return withSaverNote(prompt);
  }

  private async runTurn(
    adapter: NonNullable<ReturnType<ProviderRegistry["adapter"]>>,
    threadId: string,
    cwd: string,
    prompt: string,
    images: TurnInput["images"],
    thread: Thread,
    turn: RunningTurn,
    followUp = false,
  ) {
    // The final event is held back until the thread is idle again, so a client that
    // reacts to turn.completed can immediately send the next message.
    let completion: Extract<EventBody, { type: "turn.completed" }> | null = null;

    // Watchdog: stop the turn if the agent goes silent. Time spent waiting on the user doesn't count.
    // Before the first output, use a shorter timeout so a hung launch doesn't sit for half an hour.
    let sawOutput = false;
    // One warning a turn about orders hidden in what the agent read.
    let warned = false;
    let watchdog: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(watchdog);
      const ms = sawOutput ? this.idleTimeoutMs : this.firstOutputTimeoutMs;
      watchdog = setTimeout(() => {
        if (turn.approvals.size > 0) return arm();
        turn.stalled = true;
        turn.abort.abort();
      }, ms);
    };
    arm();

    // Answering for the user (auto modes, Stop): a one-time choice, never "always" (Gemini
    // lists "Allow All Edits" first, which would stop it asking even after the mode changes).
    const pick = (options: ApprovalOption[], kind: ApprovalDecision): ApprovalAnswer => {
      const o =
        options.find((x) => x.kind === kind && !x.persistent) ??
        options.find((x) => x.kind === kind);
      return { decision: kind, optionId: o?.id ?? kind };
    };

    const requestApproval = (
      req: ApprovalRequest,
      signal: AbortSignal,
    ): Promise<ApprovalAnswer> => {
      // Private files always ask, one time at a time, whatever the mode.
      const sensitive = req.sensitive ?? sensitiveTarget(req.input, cwd);
      const always = req.options?.length || sensitive ? undefined : req.always;
      const allowed = this.alwaysAllowed.get(threadId);
      if (always && allowed?.has(always.key))
        return Promise.resolve({ decision: "allow", optionId: ALWAYS });
      const options = req.options?.length
        ? req.options
        : always
          ? [
              DEFAULT_APPROVAL_OPTIONS[0] as ApprovalOption,
              { id: ALWAYS, label: always.label, kind: "allow" as const },
              DEFAULT_APPROVAL_OPTIONS[1] as ApprovalOption,
            ]
          : DEFAULT_APPROVAL_OPTIONS;
      // Asked after the user pressed Stop: decline silently.
      if (turn.abort.signal.aborted || signal.aborted)
        return Promise.resolve(pick(options, "deny"));
      const mode = this.store.getThread(threadId)?.mode ?? "ask";
      if (
        !sensitive &&
        options.some((o) => o.kind === "allow") &&
        modeAutoApprovesRequest(mode, { kind: req.kind, toolName: req.toolName })
      )
        return Promise.resolve(pick(options, "allow"));
      const approvalId = randomUUID();
      this.append(threadId, {
        type: "approval.requested",
        approvalId,
        toolName: req.toolName,
        input: req.input,
        kind: req.kind,
        title: sensitive ? `reach ${sensitive}` : req.title,
        ...(sensitive ? { sensitive: true } : {}),
        options: sensitive ? options.filter((o) => !o.persistent) : options,
      });
      return new Promise<ApprovalAnswer>((resolveFn) => {
        const settle = (answer: ApprovalAnswer) => {
          if (!turn.approvals.delete(approvalId)) return;
          signal.removeEventListener("abort", onAbort);
          turn.abort.signal.removeEventListener("abort", onAbort);
          this.append(threadId, {
            type: "approval.resolved",
            approvalId,
            decision: answer.decision,
            optionId: answer.optionId,
          });
          if (always && answer.optionId === ALWAYS) {
            const set = this.alwaysAllowed.get(threadId) ?? new Set<string>();
            set.add(always.key);
            this.alwaysAllowed.set(threadId, set);
            // Agents can ask several at once (two fetches in parallel): answer the rest too.
            for (const p of [...turn.approvals.values()])
              if (p.alwaysKey === always.key) p.settle({ decision: "allow", optionId: ALWAYS });
          }
          arm();
          resolveFn(answer);
        };
        const onAbort = () => settle(pick(options, "deny"));
        turn.approvals.set(approvalId, { options, settle, alwaysKey: always?.key });
        signal.addEventListener("abort", onAbort, { once: true });
        turn.abort.signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    try {
      if (thread.worktree) {
        const project = this.requireProject(thread.projectId);
        const state = await this.withGit(() =>
          ensureWorktree(project.path, thread.worktree as NonNullable<Thread["worktree"]>),
        );
        if (state === "restored")
          this.append(threadId, {
            type: "notice",
            level: "warning",
            text: `The worktree folder was missing, so Rig recreated it from branch ${thread.worktree.branch}. Committed work is there; uncommitted changes from before are not.`,
          });
      }
      // Stopped while the worktree was being prepared: don't start the agent at all.
      if (turn.abort.signal.aborted) return;
      // The secrets this turn's agent has in its environment were used just now.
      const v = vault();
      if (v?.exists) v.touch(v.inScope(this.projectIdForCwd(cwd)).map((e) => e.id));
      for await (const out of adapter.runTurn({
        cwd,
        prompt: followUp
          ? ""
          : this.secretsNote(
              thread,
              cwd,
              this.skillsNote(thread, cwd, this.saverNote(thread, prompt)),
            ),
        images,
        sessionId: thread.sessionId,
        model: thread.model,
        mode: thread.mode,
        saveTokens: thread.saveTokens,
        signal: turn.abort.signal,
        ...(followUp ? { followUp } : {}),
        requestApproval,
      })) {
        sawOutput = true;
        arm();
        if (out.kind === "delta")
          this.broadcast({
            type: "delta",
            threadId,
            text: maskText(out.text),
            ...(out.reasoning ? { reasoning: true } : {}),
          });
        else if (out.kind === "session") {
          const current = this.store.getThread(threadId);
          if (current && current.sessionId !== out.sessionId) {
            this.store.updateThread(threadId, { sessionId: out.sessionId });
            this.append(threadId, {
              type: "session.init",
              sessionId: out.sessionId,
              model: out.model,
              ...(out.commands?.length ? { commands: out.commands } : {}),
            });
          }
        } else {
          if (out.body.type === "turn.completed") {
            if (!turn.abort.signal.aborted) completion = out.body;
            continue;
          }
          this.append(threadId, out.body);
          const hint =
            out.body.type === "tool.result" && !warned ? injectionHint(out.body.content) : null;
          if (hint) {
            warned = true;
            this.append(threadId, {
              type: "notice",
              level: "warning",
              text: `Something the agent just read contains text that reads like orders to an AI ("${hint}"). That can be an attempt to make it leak keys or files. Watch what it does next, and stop it if it goes off task.`,
            });
          }
        }
      }
    } catch (err) {
      if (!turn.abort.signal.aborted)
        completion = {
          type: "turn.completed",
          outcome: "error",
          message: err instanceof Error ? err.message : String(err),
        };
    } finally {
      clearTimeout(watchdog);
      for (const p of [...turn.approvals.values()]) p.settle(pick(p.options, "deny"));
      if (turn.stalled) {
        const mins = Math.round(
          (sawOutput ? this.idleTimeoutMs : this.firstOutputTimeoutMs) / 60_000,
        );
        completion = {
          type: "turn.completed",
          outcome: "error",
          message: sawOutput
            ? `The agent stopped responding for ${mins || 1} min, so Rig stopped this turn.`
            : `The agent never responded (${mins || 1} min), so Rig stopped this turn.`,
        };
      }
      completion ??= turn.abort.signal.aborted
        ? { type: "turn.completed", outcome: "interrupted", message: "Stopped by user." }
        : {
            type: "turn.completed",
            outcome: "error",
            message: "The agent ended without a result.",
          };
      // Auth may have expired mid-session: re-check and rewrite the error so the UI can show a fix.
      if (
        completion.outcome === "error" &&
        completion.message &&
        isAuthFailure(completion.message)
      ) {
        try {
          await this.providers.refresh();
          // Detection can't see every agent's login, so the failure itself says it's signed out.
          this.providers.markSignedOut(thread.provider);
          const list = this.providers.list();
          this.broadcast({ type: "providers", providers: list });
          const status = list.find((p) => p.id === thread.provider);
          if (status)
            completion.message = rewriteAuthError(status.name, status.fix, completion.message);
        } catch {
          // Detection can fail offline; the original error still reaches the thread.
        }
      }
      // It worked, so whatever sign-in failure an earlier turn saw is over.
      if (completion.outcome === "success" && this.providers.clearSignedOut(thread.provider))
        this.broadcast({ type: "providers", providers: this.providers.list() });
      // ACP agents (OpenCode, Gemini) don't report duration — fill from wall clock.
      if (completion.durationMs == null) {
        completion = {
          ...completion,
          durationMs: Math.max(0, Date.now() - turn.startedAt),
        };
      }
      this.running.delete(threadId);
      setRunningTurns(this.running.size);
      if (this.store.getThread(threadId)) {
        // Append first so cost/token totals land before the idle upsert reaches the UI.
        this.append(threadId, completion);
        this.emitThread(this.store.updateThread(threadId, { status: "idle" }));
      }
    }
  }
}

/** A thread's title from its first message: the first line, cut at a word near 60 characters. */
/**
 * What the agent is told about documents sent with a message. Every agent gets their paths: they
 * read PDFs, Office files and text from disk with their own tools.
 */
export function attachedFilesNote(paths: string[]): string {
  if (!paths.length) return "";
  return `\n\nAttached files (read them from disk):\n${paths.map((p) => `- ${p}`).join("\n")}`;
}

export function shortTitle(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  const space = cut.lastIndexOf(" ");
  return `${(space > 30 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, "")}…`;
}
