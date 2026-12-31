/**
 * GitLab in the pull request window: open and stale merge requests, branches left over from
 * merged or closed ones, and merge / close / delete. Talks to the REST API through `glab api`,
 * so it uses whatever `glab auth login` set up (gitlab.com or a self-hosted instance).
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  GitHubBranchDeleteResult,
  GitHubMergeMethod,
  GitHubOverview,
  GitHubPrActionResult,
  GitHubPrItem,
  GitHubRepo,
} from "@rigcode/contracts";
import { findBinary } from "./agents/detect.js";
import {
  apiMessage,
  type ForgeBranchRow,
  type ForgeDonePr,
  sortForgeOverview,
} from "./forge-overview.js";
import { GitError } from "./git.js";
import { classifyForgeUrl } from "./wave-git.js";

type Out = { code: number; stdout: string; stderr: string };
/** Runs a command and returns its output. Injectable for tests. */
export type Runner = (cmd: string, args: string[], cwd: string, timeoutMs: number) => Promise<Out>;

const defaultRun: Runner = (cmd, args, cwd, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", NO_PROMPT: "1", NO_COLOR: "1" },
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        if (e?.code === "ENOENT") return reject(new GitError(`${cmd} isn't installed`));
        if (e?.killed) return reject(new GitError(`${cmd} took too long and was stopped`));
        resolve({
          code: e ? (typeof e.code === "number" ? e.code : 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });

export type GitLabDeps = { run?: Runner; glab?: string | null };

type Ctx = { run: Runner; glab: string; cwd: string; host: string; id: string; repo: GitHubRepo };

/**
 * gitlab.com, a host named in GITLAB_HOST or RIG_GITLAB_HOSTS, or one in glab's own config
 * (`glab auth login --hostname …` adds it there). Read from the file, not with `glab auth
 * status`: that would itself call the host with whatever token glab has. Exported for tests.
 */
export function trustedGitLabHost(host: string, configText?: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === "gitlab.com") return true;
  const named = [process.env.GITLAB_HOST, ...(process.env.RIG_GITLAB_HOSTS ?? "").split(",")]
    .map((x) =>
      (x ?? "")
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/\/.*$/, ""),
    )
    .filter(Boolean);
  if (named.includes(h)) return true;
  const text = configText ?? glabConfig();
  const esc = h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hosts = text.split(/^hosts:\s*$/m)[1] ?? "";
  return new RegExp(`^\\s+["']?${esc}["']?:\\s*$`, "m").test(hosts);
}

function glabConfig(): string {
  const dirs = [
    process.env.GLAB_CONFIG_DIR,
    process.env.XDG_CONFIG_HOME && join(process.env.XDG_CONFIG_HOME, "glab-cli"),
    join(homedir(), ".config", "glab-cli"),
    process.platform === "darwin" && join(homedir(), "Library", "Application Support", "glab-cli"),
    process.env.APPDATA && join(process.env.APPDATA, "glab-cli"),
  ].filter((d): d is string => !!d);
  for (const d of dirs) {
    try {
      return readFileSync(join(d, "config.yml"), "utf8");
    } catch {}
  }
  return "";
}

async function context(cwd: string, deps?: GitLabDeps): Promise<Ctx> {
  const run = deps?.run ?? defaultRun;
  const r = await run("git", ["remote", "get-url", "origin"], cwd, 5000);
  const f = r.code === 0 ? classifyForgeUrl(r.stdout.trim()) : null;
  if (!f || f.kind !== "gitlab" || !f.owner || !f.repo)
    throw new GitError("This repository has no GitLab remote named origin.");
  // `glab api --hostname` sends the user's GitLab token there. A remote named gitlab.<anything>
  // is only trusted once glab itself was signed in to that host.
  if (!trustedGitLabHost(f.host))
    throw new GitError(
      `Rig only talks to GitLab at gitlab.com and hosts you signed in to with glab. Run: glab auth login --hostname ${f.host}`,
    );
  const glab = deps && "glab" in deps ? deps.glab : findBinary(["glab"]);
  if (!glab) throw new GitError("Install the GitLab CLI (glab) to manage merge requests from Rig.");
  const path = `${f.owner}/${f.repo}`;
  return {
    run,
    glab,
    cwd,
    host: f.host,
    id: encodeURIComponent(path),
    repo: { owner: f.owner, repo: f.repo, url: `https://${f.host}/${path}` },
  };
}

function glabError(r: Out, fallback: string): string {
  const text = (r.stdout || r.stderr).trim();
  try {
    const msg = apiMessage(JSON.parse(text));
    if (msg) return msg;
  } catch {}
  if (/401|unauthorized|not logged in|no token/i.test(r.stderr + r.stdout))
    return "Sign in to GitLab once with: glab auth login";
  return (r.stderr || r.stdout).trim().split("\n").slice(-2).join("\n") || fallback;
}

async function api<T>(
  c: Ctx,
  endpoint: string,
  opts: { method?: string; fields?: Record<string, string | boolean>; fallback?: string } = {},
): Promise<T> {
  const args = ["api", "--hostname", c.host, endpoint];
  if (opts.method) args.push("-X", opts.method);
  for (const [k, v] of Object.entries(opts.fields ?? {}))
    args.push(typeof v === "boolean" ? "-F" : "-f", `${k}=${v}`);
  const r = await c.run(c.glab, args, c.cwd, 45_000);
  if (r.code !== 0) throw new GitError(glabError(r, opts.fallback ?? "GitLab didn't answer"));
  const text = r.stdout.trim();
  return (text ? JSON.parse(text) : null) as T;
}

type GlUser = {
  username: string;
  email?: string | null;
  commit_email?: string | null;
  public_email?: string | null;
  is_admin?: boolean;
};
type GlProject = {
  id: number;
  default_branch: string | null;
  web_url?: string;
  squash_option?: string;
  remove_source_branch_after_merge?: boolean;
  permissions?: {
    project_access?: { access_level?: number } | null;
    group_access?: { access_level?: number } | null;
  } | null;
};
type GlMr = {
  iid: number;
  title: string;
  web_url: string;
  state: string;
  draft?: boolean;
  work_in_progress?: boolean;
  updated_at: string;
  merged_at?: string | null;
  closed_at?: string | null;
  source_branch: string;
  target_branch: string;
  source_project_id: number;
  target_project_id: number;
  author?: { username?: string } | null;
  has_conflicts?: boolean;
  detailed_merge_status?: string;
};
type GlBranch = {
  name: string;
  default?: boolean;
  commit?: { committed_date?: string; author_email?: string; author_name?: string } | null;
};

const MAX_BRANCH_PAGES = 5;
/** Developer access and up can push, merge and delete branches. */
const DEVELOPER = 30;

/** GitLab's squash setting → the methods Rig offers. Exported for tests. */
export function gitlabMergeMethods(squashOption: string | undefined): GitHubMergeMethod[] {
  switch (squashOption) {
    case "never":
      return ["merge"];
    case "always":
      return ["squash"];
    case "default_on":
      return ["squash", "merge"];
    default:
      return ["merge", "squash"];
  }
}

/** Exported for tests. */
export function gitlabPr(m: GlMr): GitHubPrItem {
  const status = m.detailed_merge_status ?? "";
  return {
    number: m.iid,
    title: m.title,
    url: m.web_url,
    author: m.author?.username ?? null,
    draft: Boolean(m.draft ?? m.work_in_progress),
    updatedAt: m.updated_at,
    head: m.source_branch,
    base: m.target_branch,
    crossRepo: m.source_project_id !== m.target_project_id,
    mergeable:
      m.has_conflicts || status === "conflict"
        ? "conflicting"
        : status === "mergeable"
          ? "mergeable"
          : "unknown",
    mergeState: status || "unknown",
    checks: status === "ci_still_running" ? "pending" : null,
    review: status === "not_approved" ? "review_required" : null,
  };
}

export async function gitlabOverview(cwd: string, deps?: GitLabDeps): Promise<GitHubOverview> {
  const c = await context(cwd, deps);
  const p = `projects/${c.id}`;
  const mrs = (state: string) =>
    api<GlMr[]>(
      c,
      `${p}/merge_requests?state=${state}&per_page=100&order_by=updated_at&sort=desc`,
      {
        fallback: "Couldn't load merge requests from GitLab",
      },
    );
  const branchPages = async () => {
    const out: GlBranch[] = [];
    for (let page = 1; page <= MAX_BRANCH_PAGES; page++) {
      const rows = await api<GlBranch[]>(c, `${p}/repository/branches?per_page=100&page=${page}`);
      out.push(...rows);
      if (rows.length < 100) return { rows: out, truncated: false };
    }
    return { rows: out, truncated: true };
  };
  const [user, project, open, merged, closed, branches] = await Promise.all([
    api<GlUser>(c, "user", { fallback: "Sign in to GitLab once with: glab auth login" }),
    api<GlProject>(c, p, { fallback: "GitLab didn't return this project" }),
    mrs("opened"),
    mrs("merged"),
    mrs("closed"),
    branchPages(),
  ]);

  const mine = new Set(
    [user.email, user.commit_email, user.public_email]
      .filter((e): e is string => Boolean(e))
      .map((e) => e.toLowerCase()),
  );
  const rows: ForgeBranchRow[] = branches.rows.map((b) => {
    const email = b.commit?.author_email?.toLowerCase();
    return {
      name: b.name,
      lastCommitAt: b.commit?.committed_date ?? null,
      author: email && mine.has(email) ? user.username : (b.commit?.author_name ?? null),
    };
  });
  const done: ForgeDonePr[] = [...merged, ...closed].map((m) => ({
    number: m.iid,
    title: m.title,
    url: m.web_url,
    state: m.state === "merged" ? "merged" : "closed",
    author: m.author?.username ?? null,
    at: m.merged_at ?? m.closed_at ?? m.updated_at,
    head: m.source_branch,
    crossRepo: m.source_project_id !== m.target_project_id,
  }));
  const access = Math.max(
    project.permissions?.project_access?.access_level ?? 0,
    project.permissions?.group_access?.access_level ?? 0,
  );
  const defaultBranch =
    project.default_branch ?? branches.rows.find((b) => b.default)?.name ?? null;
  return sortForgeOverview(
    {
      forge: "gitlab",
      repo: project.web_url ? { ...c.repo, url: project.web_url } : c.repo,
      viewer: user.username,
      defaultBranch,
      canWrite: Boolean(user.is_admin) || access >= DEVELOPER,
      mergeMethods: gitlabMergeMethods(project.squash_option),
      deleteBranchOnMerge: Boolean(project.remove_source_branch_after_merge),
      truncated: branches.truncated || open.length >= 100,
    },
    open.map(gitlabPr),
    rows,
    done,
  );
}

async function defaultBranchOf(c: Ctx): Promise<string | null> {
  try {
    return (await api<GlProject>(c, `projects/${c.id}`)).default_branch;
  } catch {
    return null;
  }
}

async function deleteRemoteBranch(c: Ctx, branch: string): Promise<string | null> {
  const args = [
    "api",
    "--hostname",
    c.host,
    "-X",
    "DELETE",
    `projects/${c.id}/repository/branches/${encodeURIComponent(branch)}`,
  ];
  const r = await c.run(c.glab, args, c.cwd, 20_000);
  // Already gone (GitLab may remove the source branch on merge) counts as done.
  if (r.code !== 0 && !/404|Branch Not Found|Not found/i.test(r.stdout + r.stderr))
    return glabError(r, "GitLab refused to delete the branch");
  await c.run("git", ["branch", "-dr", `origin/${branch}`], c.cwd, 5000).catch(() => {});
  return null;
}

export async function gitlabDeleteBranches(
  cwd: string,
  branches: string[],
  deps?: GitLabDeps,
): Promise<GitHubBranchDeleteResult> {
  const c = await context(cwd, deps);
  const main = await defaultBranchOf(c);
  const result: GitHubBranchDeleteResult = { deleted: [], failed: [] };
  for (const branch of [...new Set(branches)]) {
    if (branch === main) {
      result.failed.push({ branch, error: "The default branch can't be deleted" });
      continue;
    }
    const error = await deleteRemoteBranch(c, branch);
    if (error) result.failed.push({ branch, error });
    else result.deleted.push(branch);
  }
  return result;
}

async function mrOf(c: Ctx, iid: number): Promise<GlMr> {
  return api<GlMr>(c, `projects/${c.id}/merge_requests/${iid}`, {
    fallback: `Couldn't find merge request !${iid}`,
  });
}

async function afterMr(c: Ctx, mr: GlMr, deleteBranch: boolean): Promise<GitHubPrActionResult> {
  const n = mr.iid;
  if (!deleteBranch || mr.source_project_id !== mr.target_project_id)
    return { number: n, branchDeleted: false };
  if (mr.source_branch === (await defaultBranchOf(c))) return { number: n, branchDeleted: false };
  const error = await deleteRemoteBranch(c, mr.source_branch);
  if (error) throw new GitError(`!${n} is done, but its branch wasn't deleted: ${error}`);
  return { number: n, branchDeleted: true };
}

export async function gitlabCloseMr(
  cwd: string,
  iid: number,
  deleteBranch: boolean,
  deps?: GitLabDeps,
): Promise<GitHubPrActionResult> {
  const c = await context(cwd, deps);
  const mr = await mrOf(c, iid);
  if (mr.state === "opened")
    await api(c, `projects/${c.id}/merge_requests/${iid}`, {
      method: "PUT",
      fields: { state_event: "close" },
      fallback: `Couldn't close !${iid}`,
    });
  return afterMr(c, mr, deleteBranch);
}

export async function gitlabMergeMr(
  cwd: string,
  iid: number,
  method: GitHubMergeMethod,
  deleteBranch: boolean,
  deps?: GitLabDeps,
): Promise<GitHubPrActionResult> {
  const c = await context(cwd, deps);
  const mr = await mrOf(c, iid);
  if (mr.state !== "merged")
    await api(c, `projects/${c.id}/merge_requests/${iid}/merge`, {
      method: "PUT",
      // The branch is deleted below, so a fork's branch or the default branch stays put.
      fields: { squash: method === "squash", should_remove_source_branch: false },
      fallback: `Couldn't merge !${iid}`,
    });
  return afterMr(c, mr, deleteBranch);
}
