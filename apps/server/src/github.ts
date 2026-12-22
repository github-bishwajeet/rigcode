import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import type {
  CreatePrResult,
  GitHubBranchDeleteResult,
  GitHubBranchItem,
  GitHubMergeMethod,
  GitHubOverview,
  GitHubPrActionResult,
  GitHubPrItem,
  GitHubRepo,
  GitHubRepoChoice,
  GitHubSetup,
  GitHubStatus,
  GitPushResult,
  IssuesListResult,
  PrPreviewLink,
  PrPreviews,
  PullRequest,
} from "@rigcode/contracts";
import { findBinary } from "./agents/detect.js";
import { GitError } from "./git.js";
import {
  accountFor,
  ghEnvFor,
  listGitHubAccounts,
  saveAccountChoice,
  savedAccountChoice,
} from "./github-accounts.js";
import { isBackendRepo, type LinkedPr, linkedPrs, previewLinks } from "./pr-previews.js";
import { parseGhIssueList } from "./wave-git.js";

type Out = { code: number; stdout: string; stderr: string };

/** Forces the gh account for calls inside it (trying each account, publishing as one). */
const runAs = new AsyncLocalStorage<string>();

/** Another repo than the project's own, picked in the GitHub window, for calls inside it. */
const pickedRepo = new AsyncLocalStorage<GitHubRepo>();
/** A rig-code[bot] token: gh runs as the app instead of the person. */
const asBot = new AsyncLocalStorage<string>();

/** Runs gh inside `fn` as rig-code[bot] (when a token is given). Git itself still runs as you. */
export function withBotToken<T>(token: string | null, fn: () => Promise<T>): Promise<T> {
  return token ? asBot.run(token, fn) : fn();
}

/** Runs `fn` against `repo` instead of the project's GitHub remote (when given). */
export function withRepo<T>(
  repo: { owner: string; repo: string } | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!repo) return fn();
  return pickedRepo.run(
    { owner: repo.owner, repo: repo.repo, url: `https://github.com/${repo.owner}/${repo.repo}` },
    fn,
  );
}

/** GH_TOKEN for the account this repo uses; nothing when that's gh's active account. */
async function ghEnv(cwd: string): Promise<Record<string, string>> {
  const bot = asBot.getStore();
  if (bot) return { GH_TOKEN: bot };
  const forced = runAs.getStore();
  if (forced) return ghEnvFor(forced);
  const repo = await origin(cwd);
  return repo ? ghEnvFor(await accountFor(repo.owner, repo.repo)) : {};
}

/** Same, for other modules that run gh in a project. */
export const ghEnvForCwd = ghEnv;

async function exec(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<Out> {
  const extra = cmd === ghPath() ? await ghEnv(cwd) : {};
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        // Never wait for a password prompt nobody can see.
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
          ...extra,
        },
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        if (e?.code === "ENOENT") return reject(new GitError(`${cmd} isn't installed`));
        if (e?.killed)
          return reject(new GitError(`${cmd} ${args[0]} took too long and was stopped`));
        resolve({
          code: e ? (typeof e.code === "number" ? e.code : 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });
}

/** owner/repo from an origin URL: https, ssh (git@github.com:o/r.git) or ssh:// forms. Exported for tests. */
export function parseGitHubRemote(url: string): GitHubRepo | null {
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  if (!m?.[1] || !m[2]) return null;
  return { owner: m[1], repo: m[2], url: `https://github.com/${m[1]}/${m[2]}` };
}

/** `git@work:o/r.git` with `Host work` → github.com in ~/.ssh/config is GitHub too. */
async function sshAliasIsGitHub(alias: string, cwd: string): Promise<boolean> {
  if (!/^[A-Za-z0-9._-]+$/.test(alias)) return false;
  const r = await exec("ssh", ["-G", alias], cwd, 3000).catch(() => null);
  const host = /^hostname\s+(\S+)/m.exec(r?.stdout ?? "")?.[1]?.toLowerCase();
  return host === "github.com" || host === "ssh.github.com";
}

/** owner/repo of a remote URL, SSH host aliases included. */
async function remoteRepo(url: string, cwd: string): Promise<GitHubRepo | null> {
  const direct = parseGitHubRemote(url);
  if (direct) return direct;
  const m = /^(?:ssh:\/\/)?[^@\s]+@([^:/\s]+)[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!m?.[1] || !m[2] || !m[3] || !(await sshAliasIsGitHub(m[1], cwd))) return null;
  return { owner: m[2], repo: m[3], url: `https://github.com/${m[2]}/${m[3]}` };
}

const remoteCache = new Map<
  string,
  { at: number; value: { name: string; repo: GitHubRepo } | null }
>();

/** The repo's GitHub remote: origin when it's on GitHub, else the first remote that is. */
export async function githubRemote(
  cwd: string,
): Promise<{ name: string; repo: GitHubRepo } | null> {
  const hit = remoteCache.get(cwd);
  if (hit && Date.now() - hit.at < 10_000) return hit.value;
  const r = await exec("git", ["remote", "-v"], cwd, 5000);
  const remotes = new Map<string, string>();
  if (r.code === 0)
    for (const line of r.stdout.split("\n")) {
      const [name, url] = line.split(/\s+/);
      if (name && url && !remotes.has(name)) remotes.set(name, url);
    }
  const order = [...remotes.keys()].sort((a, b) => Number(b === "origin") - Number(a === "origin"));
  let value: { name: string; repo: GitHubRepo } | null = null;
  for (const name of order) {
    const repo = await remoteRepo(remotes.get(name) ?? "", cwd);
    if (repo) {
      value = { name, repo };
      break;
    }
  }
  remoteCache.set(cwd, { at: Date.now(), value });
  return value;
}

/** The repo GitHub calls are about: the one picked in the window, else the project's. */
async function origin(cwd: string): Promise<GitHubRepo | null> {
  return pickedRepo.getStore() ?? (await githubRemote(cwd))?.repo ?? null;
}

const NO_REMOTE = "This project isn't on GitHub yet: none of its git remotes point to GitHub.";

async function currentBranch(cwd: string): Promise<string | null> {
  const r = await exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], cwd, 5000);
  return r.code === 0 ? r.stdout.trim() || null : null;
}

/** origin's default branch, from the remote HEAD Git recorded at clone time. */
async function defaultBranch(cwd: string): Promise<string | null> {
  const r = await exec(
    "git",
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    cwd,
    5000,
  );
  return r.code === 0 ? r.stdout.trim().replace(/^origin\//, "") || null : null;
}

const ghPath = () => findBinary(["gh"]);
let ghAuth: { at: number; ok: boolean } | null = null;

async function ghState(cwd: string): Promise<GitHubStatus["gh"]> {
  const gh = ghPath();
  if (!gh) return "missing";
  if (!ghAuth || Date.now() - ghAuth.at > 60_000) {
    const r = await exec(gh, ["auth", "status", "--hostname", "github.com"], cwd, 10_000);
    ghAuth = { at: Date.now(), ok: r.code === 0 };
  }
  return ghAuth.ok ? "ready" : "signed-out";
}

type GhPr = {
  number: number;
  url: string;
  title: string;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  reviewDecision: string | null;
  statusCheckRollup?: { status?: string; conclusion?: string; state?: string }[];
};

/** Exported for tests. */
export function toPullRequest(p: GhPr): PullRequest {
  const checks = { passed: 0, failed: 0, pending: 0 };
  for (const c of p.statusCheckRollup ?? []) {
    // Check runs have status/conclusion; commit statuses have state.
    const outcome = (c.conclusion || c.state || "").toUpperCase();
    if (c.status && c.status.toUpperCase() !== "COMPLETED") checks.pending++;
    else if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(outcome)) checks.passed++;
    else if (outcome === "PENDING" || outcome === "EXPECTED" || !outcome) checks.pending++;
    else checks.failed++;
  }
  const review = (p.reviewDecision ?? "").toLowerCase();
  return {
    number: p.number,
    url: p.url,
    title: p.title,
    state: p.state === "MERGED" ? "merged" : p.state === "CLOSED" ? "closed" : "open",
    draft: p.isDraft,
    base: p.baseRefName,
    checks,
    review:
      review === "approved" || review === "changes_requested" || review === "review_required"
        ? review
        : null,
  };
}

const PR_FIELDS = "number,url,title,state,isDraft,baseRefName,reviewDecision,statusCheckRollup";

/** `--repo owner/repo`: without it gh guesses, and with a fork it picks the upstream remote. */
const repoFlag = (repo: GitHubRepo) => ["--repo", `${repo.owner}/${repo.repo}`];

async function prFor(cwd: string, repo: GitHubRepo, branch: string): Promise<PullRequest | null> {
  const gh = ghPath();
  if (!gh) return null;
  const r = await exec(
    gh,
    ["pr", "view", branch, ...repoFlag(repo), "--json", PR_FIELDS],
    cwd,
    15_000,
  );
  if (r.code !== 0) return null; // no PR for this branch
  try {
    return toPullRequest(JSON.parse(r.stdout) as GhPr);
  } catch {
    return null;
  }
}

export async function githubStatus(cwd: string): Promise<GitHubStatus> {
  const [repo, branch] = await Promise.all([origin(cwd), currentBranch(cwd)]);
  if (!repo) return { repo: null, gh: "missing", branch, defaultBranch: null, pr: null };
  const [gh, base] = await Promise.all([ghState(cwd), defaultBranch(cwd)]);
  const pr = gh === "ready" && branch ? await prFor(cwd, repo, branch) : null;
  return { repo, gh, branch, defaultBranch: base, pr };
}

function pushError(stderr: string): string {
  if (/could not read Username|Authentication failed|terminal prompts disabled/i.test(stderr))
    return "GitHub asked for a password. Sign in once with: gh auth login (or set up an SSH key), then push again.";
  if (/Permission denied \(publickey\)/i.test(stderr))
    return "GitHub didn't accept your SSH key. Check it with: ssh -T git@github.com";
  if (/\[rejected\].*(fetch first|non-fast-forward)/i.test(stderr))
    return "GitHub has commits this branch doesn't. Pull or update the branch first, then push.";
  return stderr.trim().split("\n").slice(-3).join("\n") || "git push failed";
}

export async function push(cwd: string): Promise<GitPushResult> {
  const branch = await currentBranch(cwd);
  if (!branch) throw new GitError("Check out a branch before pushing (HEAD is detached).");
  const remote = await githubRemote(cwd);
  if (!remote) throw new GitError(NO_REMOTE);
  const r = await exec(
    "git",
    ["push", "--set-upstream", remote.name, `HEAD:refs/heads/${branch}`],
    cwd,
    120_000,
  );
  if (r.code !== 0) throw new GitError(pushError(r.stderr));
  return { branch, remote: remote.name };
}

export async function createPr(
  cwd: string,
  opts: { title: string; body: string; base: string; draft: boolean },
): Promise<CreatePrResult> {
  const repo = await origin(cwd);
  if (!repo) throw new GitError(NO_REMOTE);
  // Refuse before pushing: pushing the base branch to GitHub isn't what was asked for.
  const current = await currentBranch(cwd);
  if (current && current === opts.base)
    throw new GitError(
      `You're on ${current}, the base branch. Use a separate branch for a pull request.`,
    );
  const { branch } = await push(cwd);
  // The branch went to this remote's repo; `owner:branch` names it from any repo (a fork's PR).
  const pushedTo = (await githubRemote(cwd))?.repo ?? repo;
  const head =
    pushedTo.owner.toLowerCase() === repo.owner.toLowerCase()
      ? branch
      : `${pushedTo.owner}:${branch}`;
  const gh = ghPath();
  const compare = `${repo.url}/compare/${encodeURIComponent(opts.base)}...${encodeURIComponent(branch)}?expand=1&title=${encodeURIComponent(opts.title)}&body=${encodeURIComponent(opts.body)}`;
  if (!gh || (await ghState(cwd)) !== "ready") return { url: compare, created: false };
  const args = [
    "pr",
    "create",
    ...repoFlag(repo),
    "--head",
    head,
    "--base",
    opts.base,
    "--title",
    opts.title,
    "--body",
    opts.body,
  ];
  if (opts.draft) args.push("--draft");
  const r = await exec(gh, args, cwd, 60_000);
  if (r.code !== 0) {
    const existing = /already exists[^\n]*\n?(https:\/\/\S+)/i.exec(r.stderr + r.stdout)?.[1];
    if (existing) return { url: existing, created: false };
    throw new GitError(r.stderr.trim().split("\n").slice(-3).join("\n") || "gh pr create failed");
  }
  const url = /https:\/\/github\.com\/\S+\/pull\/\d+/.exec(r.stdout)?.[0] ?? r.stdout.trim();
  return { url, created: true };
}

// ---------- Housekeeping: open PRs and leftover branches ----------

const PRS_QUERY = `query($owner:String!,$name:String!){
  viewer{login}
  repository(owner:$owner,name:$name){
    defaultBranchRef{name}
    viewerPermission
    deleteBranchOnMerge
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
    pullRequests(states:OPEN,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){
      totalCount
      nodes{number title url isDraft updatedAt headRefName baseRefName author{login}
        isCrossRepository mergeable mergeStateStatus reviewDecision
        commits(last:1){nodes{commit{statusCheckRollup{state}}}}}
    }
  }
}`;

const REFS_QUERY = `query($owner:String!,$name:String!,$after:String){
  repository(owner:$owner,name:$name){
    refs(refPrefix:"refs/heads/",first:100,after:$after){
      totalCount
      pageInfo{hasNextPage endCursor}
      nodes{name target{... on Commit{committedDate author{user{login}}}}
        associatedPullRequests(first:5,orderBy:{field:UPDATED_AT,direction:DESC}){
          nodes{number title url state updatedAt closedAt mergedAt headRefName author{login}}}}
    }
  }
}`;

/** Branch pages to read (100 each). GitHub can't sort branches by date, so read them all. */
const MAX_REF_PAGES = 5;

type Login = { login: string } | null;
/** The GraphQL answer, as far as Rig reads it. Exported for tests. */
export type OverviewRaw = {
  viewer: { login: string };
  repository: {
    defaultBranchRef: { name: string } | null;
    viewerPermission: string | null;
    deleteBranchOnMerge: boolean;
    mergeCommitAllowed: boolean;
    squashMergeAllowed: boolean;
    rebaseMergeAllowed: boolean;
    pullRequests: {
      totalCount: number;
      nodes: {
        number: number;
        title: string;
        url: string;
        isDraft: boolean;
        updatedAt: string;
        headRefName: string;
        baseRefName: string;
        author: Login;
        isCrossRepository: boolean;
        mergeable: string;
        mergeStateStatus: string;
        reviewDecision: string | null;
        commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
      }[];
    };
    refs: {
      totalCount: number;
      nodes: {
        name: string;
        target: { committedDate?: string; author?: { user: Login } | null } | null;
        associatedPullRequests: {
          nodes: {
            number: number;
            title: string;
            url: string;
            state: string;
            updatedAt: string;
            closedAt: string | null;
            mergedAt: string | null;
            headRefName: string;
            author: Login;
          }[];
        };
      }[];
    };
  };
};

const DAY = 86_400_000;

/** Sorts the GraphQL answer into the modal's lists. Exported for tests. */
export function classifyOverview(
  repo: GitHubRepo,
  raw: OverviewRaw,
  now = Date.now(),
  staleDays = 14,
  oldBranchDays = 30,
): GitHubOverview {
  const r = raw.repository;
  const defaultBranch = r.defaultBranchRef?.name ?? null;
  const open: GitHubPrItem[] = [];
  const stale: GitHubPrItem[] = [];
  for (const p of r.pullRequests.nodes) {
    const rollup = p.commits.nodes[0]?.commit.statusCheckRollup?.state?.toUpperCase();
    const review = (p.reviewDecision ?? "").toLowerCase();
    const item: GitHubPrItem = {
      number: p.number,
      title: p.title,
      url: p.url,
      author: p.author?.login ?? null,
      draft: p.isDraft,
      updatedAt: p.updatedAt,
      head: p.headRefName,
      base: p.baseRefName,
      crossRepo: p.isCrossRepository,
      mergeable:
        p.mergeable === "MERGEABLE"
          ? "mergeable"
          : p.mergeable === "CONFLICTING"
            ? "conflicting"
            : "unknown",
      mergeState: (p.mergeStateStatus || "unknown").toLowerCase(),
      checks: !rollup
        ? null
        : rollup === "SUCCESS"
          ? "success"
          : rollup === "FAILURE" || rollup === "ERROR"
            ? "failure"
            : "pending",
      review:
        review === "approved" || review === "changes_requested" || review === "review_required"
          ? review
          : null,
    };
    (now - Date.parse(p.updatedAt) > staleDays * DAY ? stale : open).push(item);
  }

  const merged: GitHubBranchItem[] = [];
  const closed: GitHubBranchItem[] = [];
  const old: GitHubBranchItem[] = [];
  for (const ref of r.refs.nodes) {
    if (ref.name === defaultBranch) continue;
    // A branch can be the base of other PRs too; only PRs it is the head of count.
    const prs = ref.associatedPullRequests.nodes.filter((p) => p.headRefName === ref.name);
    if (prs.some((p) => p.state === "OPEN")) continue; // listed with the open PRs
    const lastCommitAt = ref.target?.committedDate ?? null;
    const base = { name: ref.name, lastCommitAt, author: ref.target?.author?.user?.login ?? null };
    const pr = prs.find((p) => p.state === "MERGED") ?? prs[0];
    if (pr) {
      const state = pr.state === "MERGED" ? "merged" : "closed";
      (state === "merged" ? merged : closed).push({
        ...base,
        pr: {
          number: pr.number,
          title: pr.title,
          url: pr.url,
          state,
          author: pr.author?.login ?? null,
          at: pr.mergedAt ?? pr.closedAt ?? pr.updatedAt,
        },
      });
    } else if (lastCommitAt && now - Date.parse(lastCommitAt) > oldBranchDays * DAY) {
      old.push({ ...base, pr: null });
    }
  }

  const newest = (a: string | null | undefined, b: string | null | undefined) =>
    (b ? Date.parse(b) : 0) - (a ? Date.parse(a) : 0);
  merged.sort((a, b) => newest(a.pr?.at, b.pr?.at));
  closed.sort((a, b) => newest(a.pr?.at, b.pr?.at));
  old.sort((a, b) => newest(a.lastCommitAt, b.lastCommitAt));

  const perm = (r.viewerPermission ?? "").toUpperCase();
  const mergeMethods: GitHubMergeMethod[] = [];
  if (r.squashMergeAllowed) mergeMethods.push("squash");
  if (r.mergeCommitAllowed) mergeMethods.push("merge");
  if (r.rebaseMergeAllowed) mergeMethods.push("rebase");
  return {
    forge: "github",
    repo,
    viewer: raw.viewer.login,
    defaultBranch,
    canWrite: ["WRITE", "MAINTAIN", "ADMIN"].includes(perm),
    mergeMethods,
    deleteBranchOnMerge: r.deleteBranchOnMerge,
    staleDays,
    oldBranchDays,
    open,
    stale,
    merged,
    closed,
    old,
    truncated: r.refs.totalCount > r.refs.nodes.length || r.pullRequests.totalCount > 100,
  };
}

function ghError(r: Out, fallback: string): string {
  const text = (r.stderr || r.stdout).trim();
  const msg = /"message":\s*"([^"]+)"/.exec(text)?.[1];
  return msg || text.split("\n").slice(-2).join("\n") || fallback;
}

/** The repo and a ready gh binary, or a clear reason why not. */
async function ghRepo(cwd: string): Promise<{ gh: string; repo: GitHubRepo }> {
  const repo = await origin(cwd);
  if (!repo) throw new GitError(NO_REMOTE);
  const gh = ghPath();
  if (!gh) throw new GitError("Install the GitHub CLI (gh) to manage pull requests from Rig.");
  if ((await ghState(cwd)) !== "ready")
    throw new GitError("Sign in to GitHub once with: gh auth login");
  return { gh, repo };
}

async function graphql<T>(gh: string, cwd: string, query: string, vars: Record<string, string>) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push("-F", `${k}=${v}`);
  const r = await exec(gh, args, cwd, 45_000);
  if (r.code !== 0) throw new GitError(ghError(r, "Couldn't load pull requests from GitHub"));
  const body = JSON.parse(r.stdout) as { data?: T; errors?: { message: string }[] };
  if (!body.data) throw new GitError(body.errors?.[0]?.message ?? "GitHub didn't answer");
  return body.data;
}

type RefsPage = {
  repository: {
    refs: OverviewRaw["repository"]["refs"] & {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
};

/**
 * The overview as the repo's account. When GitHub can't see the repo with it and no account was
 * picked by hand, the other signed-in accounts get a try, and the one that works is remembered.
 */
export async function githubOverview(cwd: string): Promise<GitHubOverview> {
  const repo = await origin(cwd);
  if (!repo) throw new GitError(NO_REMOTE);
  const first = await accountFor(repo.owner, repo.repo);
  try {
    return await overviewOnce(cwd);
  } catch (e) {
    const notFound = /Could not resolve to a Repository|didn't return this repository/i.test(
      (e as Error).message,
    );
    if (!notFound || savedAccountChoice(repo.owner, repo.repo)) throw e;
    for (const a of await listGitHubAccounts()) {
      if (!a.ok || a.login === first) continue;
      try {
        const o = await runAs.run(a.login, () => overviewOnce(cwd));
        saveAccountChoice(repo.owner, repo.repo, a.login);
        return o;
      } catch {}
    }
    throw new GitError(
      `None of the GitHub accounts signed in here can see ${repo.owner}/${repo.repo}. Sign in to one that can with: gh auth login`,
    );
  }
}

async function overviewOnce(cwd: string): Promise<GitHubOverview> {
  const { gh, repo } = await ghRepo(cwd);
  const vars = { owner: repo.owner, name: repo.repo };
  const refsAll = async () => {
    const nodes: OverviewRaw["repository"]["refs"]["nodes"] = [];
    let totalCount = 0;
    let after: string | null = null;
    for (let page = 0; page < MAX_REF_PAGES; page++) {
      const data: RefsPage = await graphql<RefsPage>(
        gh,
        cwd,
        REFS_QUERY,
        after ? { ...vars, after } : vars,
      );
      const refs = data.repository?.refs;
      if (!refs) break;
      totalCount = refs.totalCount;
      nodes.push(...refs.nodes);
      if (!refs.pageInfo.hasNextPage || !refs.pageInfo.endCursor) break;
      after = refs.pageInfo.endCursor;
    }
    return { totalCount, nodes };
  };
  const [prs, refs] = await Promise.all([
    graphql<{
      viewer: OverviewRaw["viewer"];
      repository: Omit<OverviewRaw["repository"], "refs"> | null;
    }>(gh, cwd, PRS_QUERY, vars),
    refsAll(),
  ]);
  if (!prs.repository) throw new GitError("GitHub didn't return this repository");
  return classifyOverview(repo, {
    viewer: prs.viewer,
    repository: { ...prs.repository, refs },
  });
}

// ---------- Preview deployments of open PRs ----------

const PREVIEW_FIELDS = `url title body
  comments(last:15){nodes{author{__typename} body}}
  commits(last:1){nodes{commit{deployments(last:4){nodes{environment latestStatus{environmentUrl state}}}}}}`;

type PreviewRaw = {
  url: string;
  title: string;
  body: string;
  comments: { nodes: { author: { __typename: string } | null; body: string }[] };
  commits: {
    nodes: {
      commit: {
        deployments: {
          nodes: {
            environment: string | null;
            latestStatus: { environmentUrl: string | null; state: string } | null;
          }[];
        } | null;
      };
    }[];
  };
} | null;

/** Bot comments (newest first), the body, and successful deployments, as preview links. */
export function previewsOf(pr: NonNullable<PreviewRaw>): PrPreviewLink[] {
  const out: PrPreviewLink[] = [];
  const add = (l: PrPreviewLink) => {
    if (!out.some((o) => o.url === l.url)) out.push(l);
  };
  const deployments = pr.commits.nodes[0]?.commit.deployments?.nodes ?? [];
  for (const d of [...deployments].reverse()) {
    const url = d.latestStatus?.environmentUrl;
    if (url && /^https?:\/\//.test(url) && d.latestStatus?.state === "SUCCESS")
      add({
        url,
        label: d.environment && !/^preview$/i.test(d.environment) ? d.environment : "Preview",
      });
  }
  const bots = pr.comments.nodes.filter((c) => c.author?.__typename === "Bot").reverse();
  for (const c of bots) for (const l of previewLinks(c.body)) add(l);
  for (const l of previewLinks(pr.body)) add(l);
  // Branch previews first: their URL stays the same as the PR gets new commits.
  return out
    .sort((a, b) => Number(b.label === "Branch preview") - Number(a.label === "Branch preview"))
    .slice(0, 4);
}

/**
 * Preview deployment links of these open PRs, and of the PRs in other repos their descriptions
 * link to (a frontend PR naming its backend PR), so the window can offer frontend?be=backend.
 */
export async function githubPreviews(cwd: string, numbers: number[]): Promise<PrPreviews[]> {
  const { gh, repo } = await ghRepo(cwd);
  const list = [...new Set(numbers)].slice(0, 60);
  const prs: Record<string, PreviewRaw> = {};
  for (let i = 0; i < list.length; i += 20) {
    const chunk = list.slice(i, i + 20);
    const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${chunk
      .map((n) => `p${n}: pullRequest(number:${n}){${PREVIEW_FIELDS}}`)
      .join("\n")}}}`;
    const data = await graphql<{ repository: Record<string, PreviewRaw> | null }>(gh, cwd, query, {
      owner: repo.owner,
      name: repo.repo,
    });
    Object.assign(prs, data.repository ?? {});
  }

  const linkedOf = new Map<number, LinkedPr[]>();
  const wanted = new Map<string, LinkedPr>();
  for (const n of list) {
    const pr = prs[`p${n}`];
    if (!pr) continue;
    const l = linkedPrs(pr.body, repo);
    linkedOf.set(n, l);
    for (const x of l) if (wanted.size < 30) wanted.set(`${x.owner}/${x.repo}#${x.number}`, x);
  }
  const linked = new Map<string, PreviewRaw>();
  if (wanted.size) {
    const keys = [...wanted.keys()];
    const query = `query{${keys
      .map((k, i) => {
        const x = wanted.get(k) as LinkedPr;
        return `l${i}: repository(owner:${JSON.stringify(x.owner)},name:${JSON.stringify(x.repo)}){pullRequest(number:${x.number}){${PREVIEW_FIELDS}}}`;
      })
      .join("\n")}}`;
    try {
      const data = await graphql<Record<string, { pullRequest: PreviewRaw } | null>>(
        gh,
        cwd,
        query,
        {},
      );
      keys.forEach((k, i) => {
        linked.set(k, data[`l${i}`]?.pullRequest ?? null);
      });
    } catch {
      // Linked repos this account can't see: those PRs just get no linked previews.
    }
  }

  const backendHere = isBackendRepo(repo.repo);
  return list.map((number) => {
    const pr = prs[`p${number}`];
    return {
      number,
      links: pr ? previewsOf(pr) : [],
      linked: (linkedOf.get(number) ?? []).flatMap((x) => {
        const raw = linked.get(`${x.owner}/${x.repo}#${x.number}`);
        if (!raw) return [];
        return [
          {
            repo: `${x.owner}/${x.repo}`,
            number: x.number,
            url: raw.url,
            title: raw.title,
            backend: x.backend && !backendHere,
            links: previewsOf(raw),
          },
        ];
      }),
    };
  });
}

async function deleteRemoteBranch(
  gh: string,
  repo: GitHubRepo,
  cwd: string,
  branch: string,
): Promise<string | null> {
  const ref = branch.split("/").map(encodeURIComponent).join("/");
  const r = await exec(
    gh,
    ["api", "-X", "DELETE", `repos/${repo.owner}/${repo.repo}/git/refs/heads/${ref}`],
    cwd,
    20_000,
  );
  // Already gone (GitHub may delete merged branches by itself) counts as done.
  if (r.code !== 0 && !/Reference does not exist|Not Found/i.test(r.stderr + r.stdout))
    return ghError(r, "GitHub refused to delete the branch");
  // Drop the stale origin/<branch> ref too (only for the project's own repo); the local branch,
  // if any, is left alone.
  if (!pickedRepo.getStore())
    await exec("git", ["branch", "-dr", `origin/${branch}`], cwd, 5000).catch(() => {});
  return null;
}

async function defaultBranchOf(gh: string, repo: GitHubRepo, cwd: string) {
  const r = await exec(
    gh,
    ["api", `repos/${repo.owner}/${repo.repo}`, "--jq", ".default_branch"],
    cwd,
    15_000,
  );
  return r.code === 0 ? r.stdout.trim() || null : await defaultBranch(cwd);
}

export async function deleteBranches(
  cwd: string,
  branches: string[],
): Promise<GitHubBranchDeleteResult> {
  const { gh, repo } = await ghRepo(cwd);
  const main = await defaultBranchOf(gh, repo, cwd);
  const result: GitHubBranchDeleteResult = { deleted: [], failed: [] };
  for (const branch of [...new Set(branches)]) {
    if (branch === main) {
      result.failed.push({ branch, error: "The default branch can't be deleted" });
      continue;
    }
    const error = await deleteRemoteBranch(gh, repo, cwd, branch);
    if (error) result.failed.push({ branch, error });
    else result.deleted.push(branch);
  }
  return result;
}

type PrHead = { headRefName: string; isCrossRepository: boolean; state: string };

async function prHead(gh: string, repo: GitHubRepo, cwd: string, n: number): Promise<PrHead> {
  const r = await exec(
    gh,
    [
      "pr",
      "view",
      String(n),
      "--repo",
      `${repo.owner}/${repo.repo}`,
      "--json",
      "headRefName,isCrossRepository,state",
    ],
    cwd,
    15_000,
  );
  if (r.code !== 0) throw new GitError(ghError(r, `Couldn't find pull request #${n}`));
  return JSON.parse(r.stdout) as PrHead;
}

async function afterPr(
  gh: string,
  repo: GitHubRepo,
  cwd: string,
  head: PrHead,
  n: number,
  deleteBranch: boolean,
): Promise<GitHubPrActionResult> {
  if (!deleteBranch || head.isCrossRepository) return { number: n, branchDeleted: false };
  const main = await defaultBranchOf(gh, repo, cwd);
  if (head.headRefName === main) return { number: n, branchDeleted: false };
  const error = await deleteRemoteBranch(gh, repo, cwd, head.headRefName);
  if (error) throw new GitError(`#${n} is done, but its branch wasn't deleted: ${error}`);
  return { number: n, branchDeleted: true };
}

export async function closePr(
  cwd: string,
  n: number,
  deleteBranch: boolean,
): Promise<GitHubPrActionResult> {
  const { gh, repo } = await ghRepo(cwd);
  const head = await prHead(gh, repo, cwd, n);
  if (head.state === "OPEN") {
    const r = await exec(
      gh,
      ["pr", "close", String(n), "--repo", `${repo.owner}/${repo.repo}`],
      cwd,
      30_000,
    );
    if (r.code !== 0) throw new GitError(ghError(r, `Couldn't close #${n}`));
  }
  return afterPr(gh, repo, cwd, head, n, deleteBranch);
}

export async function mergePr(
  cwd: string,
  n: number,
  method: GitHubMergeMethod,
  deleteBranch: boolean,
): Promise<GitHubPrActionResult> {
  const { gh, repo } = await ghRepo(cwd);
  const head = await prHead(gh, repo, cwd, n);
  if (head.state !== "MERGED") {
    // --repo keeps gh away from the local checkout; the branch is deleted below via the API.
    const r = await exec(
      gh,
      ["pr", "merge", String(n), "--repo", `${repo.owner}/${repo.repo}`, `--${method}`],
      cwd,
      60_000,
    );
    if (r.code !== 0) throw new GitError(ghError(r, `Couldn't merge #${n}`));
  }
  return afterPr(gh, repo, cwd, head, n, deleteBranch);
}

// ---------- Accounts and publishing ----------

/** What the GitHub window needs before anything else: accounts, and whether it's on GitHub. */
export async function githubSetup(cwd: string): Promise<GitHubSetup> {
  const gh = ghPath();
  const [accounts, remote, inside] = await Promise.all([
    gh ? listGitHubAccounts(true) : Promise.resolve([]),
    githubRemote(cwd),
    exec("git", ["rev-parse", "--is-inside-work-tree"], cwd, 5000),
  ]);
  const gitRepo = inside.code === 0 && inside.stdout.trim() === "true";
  const commits = gitRepo ? await exec("git", ["rev-parse", "--verify", "HEAD"], cwd, 5000) : null;
  const folder = cwd.split(/[\\/]/).filter(Boolean).pop() ?? "project";
  const switched = pickedRepo.getStore() ?? null;
  const repo = switched ?? remote?.repo ?? null;
  return {
    ghInstalled: Boolean(gh),
    switched: Boolean(switched),
    accounts,
    account: repo ? await accountFor(repo.owner, repo.repo) : (accounts[0]?.login ?? null),
    picked: repo ? savedAccountChoice(repo.owner, repo.repo) !== null : false,
    repo,
    gitRepo,
    hasCommits: commits?.code === 0,
    suggestedName: folder.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "project",
  };
}

/** Uses `login` for this project's GitHub repo from now on (null: choose by itself again). */
export async function setGithubAccount(cwd: string, login: string | null): Promise<GitHubSetup> {
  const repo = await origin(cwd);
  if (!repo) throw new GitError(NO_REMOTE);
  if (login && !(await listGitHubAccounts(true)).some((a) => a.login === login))
    throw new GitError(`${login} isn't signed in to gh on this computer.`);
  saveAccountChoice(repo.owner, repo.repo, login);
  return githubSetup(cwd);
}

/**
 * Creates a GitHub repo for the project as `account` and adds it as a remote (origin, or
 * "github" when origin is taken), pushing when there are commits. A folder that isn't a git
 * repo yet becomes one; nothing is committed for the user.
 */
export async function publishToGithub(
  cwd: string,
  opts: { account: string; name: string; private: boolean },
): Promise<GitHubSetup> {
  const gh = ghPath();
  if (!gh) throw new GitError("Install the GitHub CLI (gh) to publish from Rig.");
  if (await githubRemote(cwd)) throw new GitError("This project is already on GitHub.");
  if (!(await listGitHubAccounts(true)).some((a) => a.login === opts.account && a.ok))
    throw new GitError(`${opts.account} isn't signed in to gh on this computer.`);
  const name = opts.name.trim();
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name))
    throw new GitError("Use letters, numbers, dots, dashes or underscores for the repo name.");
  const inside = await exec("git", ["rev-parse", "--is-inside-work-tree"], cwd, 5000);
  if (inside.code !== 0) {
    const init = await exec("git", ["init"], cwd, 10_000);
    if (init.code !== 0) throw new GitError(init.stderr.trim() || "git init failed");
  }
  const hasCommits = (await exec("git", ["rev-parse", "--verify", "HEAD"], cwd, 5000)).code === 0;
  const taken = (await exec("git", ["remote", "get-url", "origin"], cwd, 5000)).code === 0;
  const args = [
    "repo",
    "create",
    `${opts.account}/${name}`,
    opts.private ? "--private" : "--public",
    "--source",
    ".",
    "--remote",
    taken ? "github" : "origin",
  ];
  if (hasCommits) args.push("--push");
  const r = await runAs.run(opts.account, () => exec(gh, args, cwd, 120_000));
  remoteCache.delete(cwd);
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout).trim();
    throw new GitError(
      /Name already exists/i.test(msg)
        ? `${opts.account} already has a repo named ${name}. Pick another name.`
        : msg.split("\n").slice(-2).join("\n") || "gh repo create failed",
    );
  }
  saveAccountChoice(opts.account, name, opts.account);
  return githubSetup(cwd);
}

// ---------- Switching repos in the GitHub window ----------

type ApiRepo = {
  name: string;
  owner: { login: string };
  private: boolean;
  pushed_at: string | null;
  description: string | null;
};

/**
 * Repos the GitHub window can switch to: this project's GitHub remotes first, then what each
 * signed-in account can see (its own, collaborations and orgs), most recently pushed first.
 */
export async function githubRepos(cwd: string, only?: string): Promise<GitHubRepoChoice[]> {
  const gh = ghPath();
  if (!gh) throw new GitError("Install the GitHub CLI (gh) to use GitHub from Rig.");
  const [signedIn, remote] = await Promise.all([listGitHubAccounts(), githubRemote(cwd)]);
  // One account's repos when it was picked in the window.
  const accounts = only ? signedIn.filter((a) => a.login === only) : signedIn;
  const out: GitHubRepoChoice[] = [];
  const seen = new Set<string>();
  const add = (c: GitHubRepoChoice) => {
    const key = `${c.owner}/${c.repo}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };
  const lists = await Promise.all(
    accounts
      .filter((a) => a.ok)
      .map(async (a) => {
        const r = await runAs.run(a.login, () =>
          exec(
            gh,
            [
              "api",
              "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member",
            ],
            cwd,
            30_000,
          ),
        );
        if (r.code !== 0) return [];
        try {
          return (JSON.parse(r.stdout) as ApiRepo[]).map((x) => ({ ...x, account: a.login }));
        } catch {
          return [];
        }
      }),
  );
  const all = lists.flat();
  if (remote) {
    const own = all.find(
      (x) =>
        x.owner.login.toLowerCase() === remote.repo.owner.toLowerCase() &&
        x.name.toLowerCase() === remote.repo.repo.toLowerCase(),
    );
    // Listing one account: the project's repo only when that account can see it.
    if (!only || own)
      add({
        ...remote.repo,
        private: own?.private ?? false,
        account: own?.account ?? (await accountFor(remote.repo.owner, remote.repo.repo)) ?? "",
        project: true,
        pushedAt: own?.pushed_at ?? null,
        description: own?.description ?? null,
      });
  }
  all.sort((a, b) => Date.parse(b.pushed_at ?? "0") - Date.parse(a.pushed_at ?? "0"));
  for (const x of all)
    add({
      owner: x.owner.login,
      repo: x.name,
      url: `https://github.com/${x.owner.login}/${x.name}`,
      private: x.private,
      account: x.account,
      project: false,
      pushedAt: x.pushed_at,
      description: x.description,
    });
  return out;
}

/** Open issues of the repo (the project's, or the one picked in the window). */
export async function githubIssues(cwd: string): Promise<IssuesListResult> {
  const { gh, repo } = await ghRepo(cwd);
  const r = await exec(
    gh,
    [
      "issue",
      "list",
      "--repo",
      `${repo.owner}/${repo.repo}`,
      "--json",
      "number,title,url,state",
      "--limit",
      "50",
    ],
    cwd,
    30_000,
  );
  if (r.code !== 0) throw new GitError(ghError(r, "Couldn't load issues from GitHub"));
  return { issues: parseGhIssueList(r.stdout), tracker: "github", implemented: true };
}
