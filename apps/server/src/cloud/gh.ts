/**
 * GitHub calls the cloud computer needs: the REST API with an account's own gh token, git over
 * https with that token, and `gh codespace ssh/cp` to set a new codespace up. Works the same on
 * this computer and inside the codespace (where the token comes from the cloud config).
 */
import { execFile } from "node:child_process";
import { findBinary } from "../agents/detect.js";
import { GitError } from "../git.js";

const API = "https://api.github.com";

export class GhApiError extends GitError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type Gh = { token: string; fetch?: typeof fetch };

export async function ghApi<T>(
  gh: Gh,
  method: string,
  path: string,
  body?: unknown,
  ok: number[] = [],
): Promise<T> {
  const doFetch = gh.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await doFetch(path.startsWith("https://") ? path : `${API}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${gh.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new GhApiError(`Couldn't reach GitHub: ${(e as Error).message}`, 0);
  }
  if (ok.includes(res.status)) return null as T;
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    const msg = (json as { message?: string } | null)?.message ?? `HTTP ${res.status}`;
    throw new GhApiError(
      res.status === 401
        ? "GitHub didn't accept the token. Sign in again with: gh auth login"
        : res.status === 403 && /codespace/i.test(msg + path)
          ? `GitHub: ${msg}. Give gh the codespace permission with: gh auth refresh -h github.com -s codespace`
          : `GitHub: ${msg}`,
      res.status,
    );
  }
  return json as T;
}

type Out = { code: number; stdout: string; stderr: string };

export function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string } = {},
): Promise<Out> {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
          ...opts.env,
        },
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        resolve({
          code: e ? (typeof e.code === "number" ? e.code : 1) : 0,
          stdout: String(stdout),
          stderr: e?.code === "ENOENT" ? `${cmd} isn't installed` : String(stderr),
        });
      },
    );
    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    }
  });
}

/** git with the account's token for github.com over https, and no other credential helper. */
export function gitAuthArgs(token: string): string[] {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return [
    "-c",
    "credential.helper=",
    "-c",
    `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
  ];
}

export async function git(
  token: string | null,
  args: string[],
  cwd: string,
  timeoutMs = 120_000,
): Promise<Out> {
  return run("git", [...(token ? gitAuthArgs(token) : []), ...args], { cwd, timeoutMs });
}

export async function gitOk(token: string | null, args: string[], cwd: string, timeoutMs?: number) {
  const r = await git(token, args, cwd, timeoutMs);
  if (r.code !== 0)
    throw new GitError(
      `git ${args[0]} failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ")}`,
    );
  return r.stdout;
}

// ---------- Repos, branches and files ----------

export type RepoInfo = {
  id: number;
  full_name: string;
  default_branch: string;
  private: boolean;
  owner: { login: string; type: string };
};

export async function getRepo(gh: Gh, owner: string, repo: string): Promise<RepoInfo | null> {
  try {
    return await ghApi<RepoInfo>(gh, "GET", `/repos/${owner}/${repo}`);
  } catch (e) {
    if (e instanceof GhApiError && e.status === 404) return null;
    throw e;
  }
}

/** The private repo that holds snapshots: `<account>/rig-cloud`, made on first use. */
export async function ensureSnapshotRepo(gh: Gh, account: string): Promise<RepoInfo> {
  const have = await getRepo(gh, account, SNAPSHOT_REPO);
  if (have) {
    if (!have.private)
      throw new GitError(
        `${account}/${SNAPSHOT_REPO} exists and is public. Make it private (or rename it) so Rig can keep snapshots there.`,
      );
    return have;
  }
  return ghApi<RepoInfo>(gh, "POST", "/user/repos", {
    name: SNAPSHOT_REPO,
    private: true,
    auto_init: true,
    description:
      "Rig cloud computer: snapshots of your computer's work in progress. Private; made by Rig.",
    has_issues: false,
    has_projects: false,
    has_wiki: false,
  });
}

/** The private repo Rig keeps for the cloud computer (another name only for testing). */
export const SNAPSHOT_REPO = process.env.RIG_CLOUD_REPO || "rig-cloud";
/** Branch on a project's repo with the startup files of a per-project codespace (before 0.6.87). */
export const CLOUD_BRANCH = "rig-cloud";
/** Branch of rig-cloud with the cloud computer's startup files; its codespace runs from it. */
export const COMPUTER_BRANCH = "computer";

async function branchSha(gh: Gh, owner: string, repo: string, branch: string) {
  try {
    const r = await ghApi<{ object: { sha: string } }>(
      gh,
      "GET",
      `/repos/${owner}/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
    );
    return r.object.sha;
  } catch (e) {
    if (e instanceof GhApiError && e.status === 404) return null;
    throw e;
  }
}

/**
 * Makes `branch` of the repo: `defaultBranch` plus the startup files, committed through the API
 * so nothing changes in any folder on this computer.
 */
export async function ensureCloudBranch(
  gh: Gh,
  owner: string,
  repo: string,
  defaultBranch: string,
  files: Record<string, string>,
  branch: string = CLOUD_BRANCH,
): Promise<void> {
  const base = await branchSha(gh, owner, repo, defaultBranch);
  if (!base)
    throw new GitError(
      `${owner}/${repo} has no ${defaultBranch} branch on GitHub yet. Push it first.`,
    );
  const have = await branchSha(gh, owner, repo, branch);
  const parent = have ?? base;
  const baseTree = (
    await ghApi<{ tree: { sha: string } }>(
      gh,
      "GET",
      `/repos/${owner}/${repo}/git/commits/${parent}`,
    )
  ).tree.sha;
  const tree = await ghApi<{ sha: string }>(gh, "POST", `/repos/${owner}/${repo}/git/trees`, {
    base_tree: baseTree,
    tree: Object.entries(files).map(([path, content]) => ({
      path,
      mode: path.endsWith(".sh") ? "100755" : "100644",
      type: "blob",
      content,
    })),
  });
  if (tree.sha === baseTree && have) return;
  const commit = await ghApi<{ sha: string }>(gh, "POST", `/repos/${owner}/${repo}/git/commits`, {
    message:
      "Rig cloud computer: startup files\n\nOnly used to start Rig in a codespace. Safe to delete with the cloud computer.",
    tree: tree.sha,
    parents: [parent],
  });
  if (have)
    await ghApi(gh, "PATCH", `/repos/${owner}/${repo}/git/refs/heads/${branch}`, {
      sha: commit.sha,
      force: true,
    });
  else
    await ghApi(gh, "POST", `/repos/${owner}/${repo}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha: commit.sha,
    });
}

export async function deleteBranch(gh: Gh, owner: string, repo: string, branch: string) {
  await ghApi(
    gh,
    "DELETE",
    `/repos/${owner}/${repo}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
    undefined,
    [404, 422],
  );
}

// ---------- Codespaces ----------

export type Codespace = {
  name: string;
  state: string;
  web_url: string;
  repository: { full_name: string };
  git_status?: { ref?: string };
};

export const MACHINE = "basicLinux32gb";
export const DEVCONTAINER = ".devcontainer/rig-cloud/devcontainer.json";

export async function createCodespace(
  gh: Gh,
  owner: string,
  repo: string,
  opts: { idleMinutes: number; ref?: string; displayName?: string },
): Promise<Codespace> {
  return ghApi<Codespace>(gh, "POST", `/repos/${owner}/${repo}/codespaces`, {
    ref: opts.ref ?? CLOUD_BRANCH,
    machine: MACHINE,
    devcontainer_path: DEVCONTAINER,
    idle_timeout_minutes: opts.idleMinutes,
    // Kept for 30 days after its last stop; Rig wakes it often enough to keep it.
    retention_period_minutes: 43200,
    display_name: (opts.displayName ?? `Rig cloud ${repo}`)
      .replace(/[^A-Za-z0-9 ._-]/g, "-")
      .slice(0, 48),
  });
}

export async function getCodespace(gh: Gh, name: string): Promise<Codespace | null> {
  try {
    return await ghApi<Codespace>(gh, "GET", `/user/codespaces/${name}`);
  } catch (e) {
    if (e instanceof GhApiError && e.status === 404) return null;
    throw e;
  }
}

export async function startCodespace(gh: Gh, name: string): Promise<Codespace> {
  return ghApi<Codespace>(gh, "POST", `/user/codespaces/${name}/start`);
}

export async function stopCodespace(gh: Gh, name: string): Promise<void> {
  await ghApi(gh, "POST", `/user/codespaces/${name}/stop`);
}

export async function deleteCodespace(gh: Gh, name: string): Promise<void> {
  await ghApi(gh, "DELETE", `/user/codespaces/${name}`, undefined, [404]);
}

/** Waits until the codespace is Available (starting it when it's stopped). */
export async function waitAvailable(
  gh: Gh,
  name: string,
  onState?: (s: string) => void,
  timeoutMs = 10 * 60_000,
): Promise<Codespace> {
  const until = Date.now() + timeoutMs;
  let started = false;
  for (;;) {
    const c = await getCodespace(gh, name);
    if (!c) throw new GitError("The codespace is gone. Set the cloud computer up again.");
    onState?.(c.state);
    if (c.state === "Available") return c;
    if (["Shutdown", "ShuttingDown"].includes(c.state) && !started && c.state === "Shutdown") {
      started = true;
      await startCodespace(gh, name).catch(() => {});
    }
    if (["Failed", "Deleted", "Unavailable"].includes(c.state))
      throw new GitError(`The codespace is ${c.state.toLowerCase()} on GitHub.`);
    if (Date.now() > until) throw new GitError("The codespace took too long to start.");
    await new Promise((r) => setTimeout(r, 4000));
  }
}

/** `gh codespace …` as the account (the token alone; the user's active gh account stays). */
export function ghCodespace(
  token: string,
  args: string[],
  opts: { input?: string; timeoutMs?: number } = {},
) {
  const bin = findBinary(["gh"]);
  if (!bin) throw new GitError("Install the GitHub CLI (gh) to set up a cloud computer.");
  return run(bin, ["codespace", ...args], {
    env: { GH_TOKEN: token },
    timeoutMs: opts.timeoutMs ?? 300_000,
    input: opts.input ?? "",
  });
}
