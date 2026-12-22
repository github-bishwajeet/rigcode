/**
 * Read-mostly Git helpers for the Changes panel: status, per-file diff, and commit.
 * Never pushes, never rewrites history, and only touches paths that `git status` reported.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { GitFile, GitStatus } from "@rigcode/contracts";

const MAX_DIFF_BYTES = 400_000;
const MAX_UNTRACKED_BYTES = 200_000;
/** Git's well-known empty tree, used to diff in repos without any commits. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export class GitError extends Error {}

type Result = { code: number; stdout: string; stderr: string };

function git(cwd: string, args: string[], timeoutMs = 15_000): Promise<Result> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        env: {
          ...process.env,
          LC_ALL: "C",
          GIT_TERMINAL_PROMPT: "0",
          // Don't fight the agent for .git/index.lock while only reading.
          GIT_OPTIONAL_LOCKS: "0",
        },
      },
      (err, stdout, stderr) => {
        const e = err as
          | (NodeJS.ErrnoException & { killed?: boolean; code?: number | string })
          | null;
        if (e?.code === "ENOENT")
          // A missing folder fails the same way as a missing git.
          return reject(
            new GitError(
              !existsSync(cwd)
                ? `The folder ${cwd} doesn't exist anymore. It may have been moved, deleted or cleaned up.`
                : process.platform === "darwin"
                  ? "Git isn't installed. Install it with: xcode-select --install"
                  : "Git isn't installed. Install it from https://git-scm.com/downloads",
            ),
          );
        if (e?.killed) return reject(new GitError(`git ${args[0]} took too long and was stopped`));
        resolve({
          code: e ? (typeof e.code === "number" ? e.code : 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });
}

async function gitOk(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
  const r = await git(cwd, args, timeoutMs);
  if (r.code !== 0)
    throw new GitError(friendly(r.stderr.trim() || r.stdout.trim() || `git ${args[0]} failed`));
  return r.stdout;
}

function friendly(message: string): string {
  if (/please tell me who you are|unable to auto-detect email/i.test(message))
    return 'Git doesn\'t know who you are yet. Run: git config --global user.name "Your Name" && git config --global user.email you@example.com';
  if (/index\.lock/.test(message))
    return "Another Git process is running in this project (maybe the agent). Try again in a moment.";
  return message;
}

const kindOf = (x: string, y: string): GitFile["kind"] => {
  if (x === "D" || y === "D") return "deleted";
  if (x === "A") return "added";
  if (x === "R" || x === "C") return "renamed";
  return "modified";
};

/** Parses `git status --porcelain=v2 --branch -z`. Exported for tests. */
export function parseStatus(out: string): Omit<GitStatus, "isRepo" | "merging"> {
  const s: Omit<GitStatus, "isRepo" | "merging"> = {
    branch: null,
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    hasCommits: true,
    files: [],
  };
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] ?? "";
    if (!p) continue;
    if (p.startsWith("# branch.oid ")) s.hasCommits = p.slice(13) !== "(initial)";
    else if (p.startsWith("# branch.head ")) {
      const head = p.slice(14);
      s.detached = head === "(detached)";
      s.branch = s.detached ? null : head;
    } else if (p.startsWith("# branch.upstream ")) s.upstream = p.slice(18);
    else if (p.startsWith("# branch.ab ")) {
      const m = p.match(/\+(\d+) -(\d+)/);
      if (m) {
        s.ahead = Number(m[1]);
        s.behind = Number(m[2]);
      }
    } else if (p.startsWith("1 ")) {
      const f = p.split(" ");
      const xy = f[1] ?? "..";
      s.files.push({
        path: f.slice(8).join(" "),
        index: xy[0] ?? ".",
        worktree: xy[1] ?? ".",
        kind: kindOf(xy[0] ?? ".", xy[1] ?? "."),
      });
    } else if (p.startsWith("2 ")) {
      const f = p.split(" ");
      const xy = f[1] ?? "..";
      const origPath = parts[++i] ?? "";
      s.files.push({
        path: f.slice(9).join(" "),
        origPath,
        index: xy[0] ?? ".",
        worktree: xy[1] ?? ".",
        kind: "renamed",
      });
    } else if (p.startsWith("u ")) {
      const f = p.split(" ");
      const xy = f[1] ?? "UU";
      s.files.push({
        path: f.slice(10).join(" "),
        index: xy[0] ?? "U",
        worktree: xy[1] ?? "U",
        kind: "conflicted",
      });
    } else if (p.startsWith("? "))
      s.files.push({ path: p.slice(2), index: "?", worktree: "?", kind: "untracked" });
  }
  return s;
}

export async function gitStatus(cwd: string): Promise<GitStatus> {
  const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true")
    return {
      isRepo: false,
      branch: null,
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      hasCommits: false,
      merging: false,
      files: [],
    };
  const out = await gitOk(cwd, [
    "status",
    "--porcelain=v2",
    "--branch",
    "-z",
    "--untracked-files=all",
  ]);
  return { isRepo: true, ...parseStatus(out), merging: await isMerging(cwd) };
}

/** A configured git remote name + fetch/push URL. */
export type GitRemote = { name: string; url: string };

/**
 * Lists remotes from `git remote -v`. Prefers the fetch URL when both exist.
 * Returns [] when cwd is not a repo or remotes cannot be read — never throws for that.
 */
export async function listRemotes(cwd: string): Promise<GitRemote[]> {
  const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") return [];
  const r = await git(cwd, ["remote", "-v"]);
  if (r.code !== 0) return [];
  const byName = new Map<string, { fetch?: string; push?: string }>();
  for (const line of r.stdout.split("\n")) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)\s*$/.exec(line.trim());
    if (!m) continue;
    const name = m[1]!;
    const url = m[2]!;
    const side = m[3] as "fetch" | "push";
    const cur = byName.get(name) ?? {};
    cur[side] = url;
    byName.set(name, cur);
  }
  return [...byName.entries()]
    .map(([name, urls]) => ({
      name,
      url: urls.fetch ?? urls.push ?? "",
    }))
    .filter((remote) => remote.url.length > 0)
    .sort((a, b) => {
      // origin first, then stable alphabetical by name
      if (a.name === "origin") return -1;
      if (b.name === "origin") return 1;
      return a.name.localeCompare(b.name);
    });
}

/**
 * Makes sure `cwd` is a Git repo. Optionally creates an empty initial commit
 * (needed before `git worktree add` can run). Uses a one-shot identity so we
 * don't require the user to have configured `user.name` / `user.email` yet.
 */
export async function ensureGitRepo(
  cwd: string,
  opts: { emptyCommit?: boolean } = {},
): Promise<GitStatus> {
  let status = await gitStatus(cwd);
  if (!status.isRepo) {
    await gitOk(cwd, ["init"]);
    status = await gitStatus(cwd);
  }
  if (opts.emptyCommit && !status.hasCommits) {
    await gitOk(cwd, [
      "-c",
      "user.name=Rig",
      "-c",
      "user.email=rig@localhost",
      "commit",
      "--allow-empty",
      "-m",
      "Initial commit",
    ]);
    status = await gitStatus(cwd);
  }
  return status;
}

/** Rejects paths that aren't plain repo-relative paths. */
function safeRelative(path: string) {
  const n = normalize(path);
  if (!path || isAbsolute(path) || n.startsWith("..") || n.includes("\0"))
    throw new GitError(`Invalid path: ${path}`);
  return n;
}

/**
 * The repository's top folder. `git status` prints paths from there, so anything that takes
 * those paths back (diff, add, commit) runs there too: a project can be a subfolder of a repo.
 */
async function repoRoot(cwd: string): Promise<string> {
  const r = await git(cwd, ["rev-parse", "--show-toplevel"]);
  return (r.code === 0 && r.stdout.trim()) || cwd;
}

const looksBinary = (buf: Buffer) => buf.subarray(0, 8000).includes(0);

/** Unified diff of one changed file against HEAD (or nothing, for new files). */
export async function gitDiff(
  cwd: string,
  path: string,
): Promise<{ path: string; diff: string; binary: boolean; truncated: boolean }> {
  const status = await gitStatus(cwd);
  if (!status.isRepo) throw new GitError("This project isn't a Git repository");
  const file = status.files.find((f) => f.path === path);
  if (!file) throw new GitError(`${path} has no changes`);
  const rel = safeRelative(file.path);
  const root = await repoRoot(cwd);

  if (file.kind === "untracked") {
    const abs = join(root, rel);
    const st = statSync(abs);
    if (!st.isFile()) return { path, diff: "", binary: false, truncated: false };
    const buf = readFileSync(abs).subarray(0, MAX_UNTRACKED_BYTES + 1);
    if (looksBinary(buf)) return { path, diff: "", binary: true, truncated: false };
    const truncated = st.size > MAX_UNTRACKED_BYTES;
    const text = buf.subarray(0, MAX_UNTRACKED_BYTES).toString("utf8");
    const lines = text.replace(/\n$/, "").split("\n");
    const diff = `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
    return { path, diff, binary: false, truncated };
  }

  const base = status.hasCommits ? "HEAD" : EMPTY_TREE;
  const paths = file.origPath ? [safeRelative(file.origPath), rel] : [rel];
  const out = await gitOk(root, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "-M",
    base,
    "--",
    ...paths,
  ]);
  const binary = /^Binary files .* differ$/m.test(out);
  const truncated = out.length > MAX_DIFF_BYTES;
  return { path, diff: truncated ? out.slice(0, MAX_DIFF_BYTES) : out, binary, truncated };
}

/**
 * Commits the given changed files (or every change when `paths` is empty).
 * Only paths currently reported by `git status` are accepted.
 */
export async function gitCommit(
  cwd: string,
  message: string,
  paths: string[],
): Promise<{ sha: string; summary: string }> {
  const msg = message.trim();
  if (!msg) throw new GitError("Write a commit message first");
  const status = await gitStatus(cwd);
  if (!status.isRepo) throw new GitError("This project isn't a Git repository");
  const changed = new Map(status.files.map((f) => [f.path, f]));
  const root = await repoRoot(cwd);
  if (status.merging) return commitMerge(root, msg, status.files, paths);
  if (status.files.some((f) => f.kind === "conflicted"))
    throw new GitError("Resolve the merge conflicts before committing");
  if (!changed.size) throw new GitError("There's nothing to commit");
  const chosen = paths.length ? paths : [...changed.keys()];
  const toAdd: string[] = [];
  const pathspec: string[] = [];
  for (const p of chosen) {
    const f = changed.get(p);
    if (!f) throw new GitError(`${p} has no changes to commit`);
    toAdd.push(safeRelative(f.path));
    pathspec.push(safeRelative(f.path));
    // A rename is already staged (its old path is gone from disk and index), but the
    // commit must include the removal of the old path too.
    if (f.origPath) pathspec.push(safeRelative(f.origPath));
  }
  // Stage exactly these paths (including deletions and new files), then commit only them,
  // leaving anything else the user staged untouched.
  await gitOk(root, ["add", "-A", "--", ...toAdd], 60_000);
  const r = await git(root, ["commit", "--no-edit", "-m", msg, "--", ...pathspec], 120_000);
  if (r.code !== 0) {
    const text = r.stderr.trim() || r.stdout.trim();
    if (/nothing (added )?to commit|no changes added/i.test(text))
      throw new GitError("There's nothing to commit");
    throw new GitError(friendly(text || "git commit failed"));
  }
  return lastCommit(cwd);
}

async function lastCommit(cwd: string) {
  const sha = (await gitOk(cwd, ["rev-parse", "--short", "HEAD"])).trim();
  const summary = (await gitOk(cwd, ["log", "-1", "--format=%s"])).trim();
  return { sha, summary };
}

/** Concludes a merge: every change goes in (Git can't commit part of a merge). */
async function commitMerge(cwd: string, msg: string, files: GitFile[], paths: string[]) {
  const all = new Set(files.map((f) => f.path));
  if (paths.length && (paths.length < all.size || paths.some((p) => !all.has(p))))
    throw new GitError("A merge is in progress, so every changed file must be committed together.");
  const left = unresolved(cwd, files);
  if (left.length)
    throw new GitError(
      `Fix the conflict markers (<<<<<<< and >>>>>>>) in ${listFiles(left)} first, or abort the merge.`,
    );
  await gitOk(cwd, ["add", "-A"], 60_000);
  const r = await git(cwd, ["commit", "--no-edit", "-m", msg], 120_000);
  if (r.code !== 0)
    throw new GitError(friendly(r.stderr.trim() || r.stdout.trim() || "git commit failed"));
  return lastCommit(cwd);
}

// ---------- Worktrees (one isolated checkout per thread) ----------

export type Worktree = { path: string; branch: string; baseBranch: string | null };

/** Makes a branch-safe slug from free text. */
export function slugify(text: string, max = 32): string {
  const s = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
  return s || "thread";
}

/**
 * Creates `<root>/<name>` as a new worktree on a new branch `rig/<name>`, starting at HEAD.
 * Initializes the project as a Git repo (with an empty first commit) when needed.
 */
export async function createWorktree(repo: string, root: string, name: string): Promise<Worktree> {
  const status = await ensureGitRepo(repo, { emptyCommit: true });
  const branch = `rig/${name}`;
  const path = join(root, name);
  if (await branchExists(repo, branch)) {
    // Left from turning this thread's worktree off and on again: use it again, unless another
    // worktree has it checked out.
    await git(repo, ["worktree", "prune"]);
    const list = await gitOk(repo, ["worktree", "list", "--porcelain"]);
    if (list.split("\n").some((l) => l === `branch refs/heads/${branch}`))
      throw new GitError(`A branch named ${branch} already exists`);
    // No commits of its own: move it up to HEAD. Otherwise keep its commits.
    const behind = await git(repo, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD"]);
    await gitOk(
      repo,
      behind.code === 0
        ? ["worktree", "add", "-B", branch, path, "HEAD"]
        : ["worktree", "add", path, branch],
      120_000,
    );
    return { path, branch, baseBranch: status.branch };
  }
  try {
    await gitOk(repo, ["worktree", "add", "-b", branch, path, "HEAD"], 120_000);
  } catch (err) {
    // `worktree add -b` makes the branch even when adding the folder fails.
    await git(repo, ["branch", "-D", branch]).catch(() => {});
    throw err;
  }
  return { path, branch, baseBranch: status.branch };
}

/** Recreates a missing worktree folder from its branch (e.g. after the user deleted it). */
export async function ensureWorktree(repo: string, wt: Worktree): Promise<"ok" | "restored"> {
  try {
    if (statSync(wt.path).isDirectory()) {
      const inside = await git(wt.path, ["rev-parse", "--is-inside-work-tree"]);
      if (inside.code === 0) return "ok";
    }
  } catch {}
  await git(repo, ["worktree", "prune"]);
  const branch = await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${wt.branch}`]);
  if (branch.code !== 0)
    throw new GitError(
      `This thread's worktree branch ${wt.branch} no longer exists, so its files can't be restored. Start a new thread.`,
    );
  await gitOk(repo, ["worktree", "add", wt.path, wt.branch], 120_000);
  return "restored";
}

/**
 * Removes the worktree folder if it has no uncommitted changes. The branch is always kept.
 * Returns why it was kept, or null when removed (or already gone).
 */
export async function removeWorktree(repo: string, wt: Worktree): Promise<string | null> {
  try {
    statSync(wt.path);
  } catch {
    await git(repo, ["worktree", "prune"]);
    return null;
  }
  const status = await gitStatus(wt.path).catch(() => null);
  if (status?.isRepo && status.files.length)
    return `Kept the worktree at ${wt.path} because it has ${status.files.length} uncommitted change${status.files.length === 1 ? "" : "s"}. Branch ${wt.branch} is kept too.`;
  const r = await git(repo, ["worktree", "remove", wt.path], 60_000);
  if (r.code !== 0) return `Couldn't remove the worktree at ${wt.path}: ${r.stderr.trim()}`;
  return null;
}

// ---------- Merging a thread's worktree branch ----------

/** True when a merge was started in this folder and not yet committed or aborted. */
export async function isMerging(cwd: string): Promise<boolean> {
  return (await git(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0;
}

async function branchExists(repo: string, branch: string) {
  return (await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
}

/** Commits on `branch` not on `base` (ahead) and the reverse (behind). Null if either is missing. */
export async function compareBranches(
  repo: string,
  base: string,
  branch: string,
): Promise<{ ahead: number; behind: number } | null> {
  if (!(await branchExists(repo, base)) || !(await branchExists(repo, branch))) return null;
  const out = await gitOk(repo, [
    "rev-list",
    "--left-right",
    "--count",
    `refs/heads/${base}...refs/heads/${branch}`,
  ]);
  const [behind, ahead] = out.trim().split(/\s+/).map(Number);
  return { ahead: ahead ?? 0, behind: behind ?? 0 };
}

const CONFLICT_MARKER = /^(<{7}|>{7})( |$)/m;

/** Conflicted files whose text still contains conflict markers. Missing files count as resolved. */
function unresolved(cwd: string, files: GitFile[]): string[] {
  return files
    .filter((f) => f.kind === "conflicted")
    .filter((f) => {
      try {
        return CONFLICT_MARKER.test(readFileSync(join(cwd, safeRelative(f.path)), "utf8"));
      } catch {
        return false;
      }
    })
    .map((f) => f.path);
}

const listFiles = (paths: string[], max = 5) =>
  paths.slice(0, max).join(", ") + (paths.length > max ? ` and ${paths.length - max} more` : "");

/**
 * Merges the thread's branch into its base branch in the project folder (`--no-ff`).
 * Refuses rather than leave the user's own checkout half merged: on conflicts it aborts.
 */
export async function mergeIntoBase(
  repo: string,
  wt: Worktree,
  title: string,
): Promise<{ into: string; commits: number; sha: string }> {
  const own = await gitStatus(wt.path);
  if (own.files.length)
    throw new GitError(
      `This thread has ${own.files.length} uncommitted change${own.files.length === 1 ? "" : "s"}. Commit them first, then merge.`,
    );
  if (await isMerging(wt.path))
    throw new GitError("Finish or abort the merge in this thread's worktree first.");
  const project = await gitStatus(repo);
  if (!project.isRepo) throw new GitError("The project folder isn't a Git repository anymore.");
  if (project.detached || !project.branch)
    throw new GitError("The project folder is on a detached HEAD. Check out a branch there first.");
  const into = wt.baseBranch ?? project.branch;
  if (project.branch !== into)
    throw new GitError(
      `This thread branched from ${into}, but the project folder is on ${project.branch}. Check out ${into} there first.`,
    );
  if (await isMerging(repo))
    throw new GitError("A merge is already in progress in the project folder. Finish it first.");
  const dirty = project.files.filter((f) => f.kind !== "untracked");
  if (dirty.length)
    throw new GitError(
      `The project folder has uncommitted changes (${listFiles(dirty.map((f) => f.path))}). Commit or stash them before merging.`,
    );
  const cmp = await compareBranches(repo, into, wt.branch);
  if (!cmp) throw new GitError(`Branch ${into} or ${wt.branch} no longer exists.`);
  if (cmp.ahead === 0)
    throw new GitError(`Nothing to merge: ${wt.branch} has no commits that ${into} doesn't have.`);
  const oneLine = title.replace(/\s+/g, " ").trim().slice(0, 72);
  const msg = `Merge ${wt.branch} into ${into}${oneLine ? `\n\n${oneLine}` : ""}`;
  const r = await git(repo, ["merge", "--no-ff", "--no-edit", "-m", msg, wt.branch], 120_000);
  if (r.code !== 0) {
    if (await isMerging(repo)) {
      const conflicts = (await gitStatus(repo)).files
        .filter((f) => f.kind === "conflicted")
        .map((f) => f.path);
      await git(repo, ["merge", "--abort"], 60_000);
      if (conflicts.length)
        throw new GitError(
          `Merging would conflict in ${listFiles(conflicts)}, so nothing was changed. Use "Update from ${into}" to bring ${into} into this thread, fix the conflicts there, then merge again.`,
        );
    }
    throw new GitError(friendly(r.stderr.trim() || r.stdout.trim() || "git merge failed"));
  }
  const sha = (await gitOk(repo, ["rev-parse", "--short", "HEAD"])).trim();
  return { into, commits: cmp.ahead, sha };
}

/**
 * Merges the base branch into the thread's branch, inside its worktree. Conflicts are left in
 * place (the worktree is isolated) so the agent or the user can fix them and commit.
 */
export async function updateFromBase(
  wt: Worktree,
): Promise<{ from: string; commits: number; conflicts: string[] }> {
  const from = wt.baseBranch;
  if (!from)
    throw new GitError(
      "This thread didn't start from a branch, so there's nothing to update from.",
    );
  const own = await gitStatus(wt.path);
  if (own.files.length)
    throw new GitError(
      `This thread has ${own.files.length} uncommitted change${own.files.length === 1 ? "" : "s"}. Commit them first, then update.`,
    );
  if (await isMerging(wt.path))
    throw new GitError("A merge is already in progress here. Finish or abort it first.");
  const cmp = await compareBranches(wt.path, from, wt.branch);
  if (!cmp) throw new GitError(`Branch ${from} or ${wt.branch} no longer exists.`);
  if (cmp.behind === 0) throw new GitError(`Already up to date with ${from}.`);
  const r = await git(
    wt.path,
    ["merge", "--no-edit", "-m", `Merge ${from} into ${wt.branch}`, from],
    120_000,
  );
  if (r.code === 0) return { from, commits: cmp.behind, conflicts: [] };
  if (await isMerging(wt.path)) {
    const conflicts = (await gitStatus(wt.path)).files
      .filter((f) => f.kind === "conflicted")
      .map((f) => f.path);
    if (conflicts.length) return { from, commits: cmp.behind, conflicts };
  }
  throw new GitError(friendly(r.stderr.trim() || r.stdout.trim() || "git merge failed"));
}

/** Aborts a merge in progress. */
export async function abortMerge(cwd: string): Promise<void> {
  if (!(await isMerging(cwd))) throw new GitError("There's no merge in progress.");
  await gitOk(cwd, ["merge", "--abort"], 60_000);
}
