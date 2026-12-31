/**
 * Bitbucket Cloud in the pull request window: open and stale pull requests, branches left over
 * from merged or declined ones, and merge / decline / delete. Uses the REST API with the
 * Atlassian email + API token (or username + app password) from Settings → Integrations.
 */
import { execFile } from "node:child_process";
import type {
  GitHubBranchDeleteResult,
  GitHubMergeMethod,
  GitHubOverview,
  GitHubPrActionResult,
  GitHubPrItem,
  GitHubRepo,
} from "@rigcode/contracts";
import {
  apiMessage,
  type ForgeBranchRow,
  type ForgeDonePr,
  sortForgeOverview,
} from "./forge-overview.js";
import { GitError } from "./git.js";
import { classifyForgeUrl } from "./wave-git.js";

const API = "https://api.bitbucket.org/2.0";
const TIMEOUT_MS = 30_000;

export type BitbucketDeps = {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** origin's URL; read from git when left out. */
  originUrl?: string;
};

type Ctx = {
  deps?: BitbucketDeps;
  auth: string;
  slug: string;
  repo: GitHubRepo;
  cwd: string;
};

function gitOrigin(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["remote", "get-url", "origin"], { cwd, timeout: 5000 }, (err, stdout) =>
      resolve(err ? null : String(stdout).trim()),
    );
  });
}

async function context(cwd: string, deps?: BitbucketDeps): Promise<Ctx> {
  const url = deps?.originUrl ?? (await gitOrigin(cwd));
  const f = url ? classifyForgeUrl(url) : null;
  if (!f || f.host !== "bitbucket.org" || !f.owner || !f.repo)
    throw new GitError("This repository has no Bitbucket Cloud remote named origin.");
  const env = deps?.env ?? process.env;
  const user = env.BITBUCKET_USER?.trim();
  const token = env.BITBUCKET_API_TOKEN?.trim();
  if (!user || !token)
    throw new GitError("Add your Bitbucket email and API token in Settings → Integrations first.");
  const slug = `${encodeURIComponent(f.owner)}/${encodeURIComponent(f.repo)}`;
  return {
    deps,
    auth: `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`,
    slug,
    repo: { owner: f.owner, repo: f.repo, url: `https://bitbucket.org/${f.owner}/${f.repo}` },
    cwd,
  };
}

/** Whether `url` is on Bitbucket's API host, over https. */
function onApi(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.host === "api.bitbucket.org" && !u.username && !u.password;
  } catch {
    return false;
  }
}

async function bb<T>(
  c: Ctx,
  pathOrUrl: string,
  opts: { method?: string; body?: unknown; fallback?: string; okStatus?: number[] } = {},
): Promise<T> {
  const doFetch = c.deps?.fetch ?? globalThis.fetch;
  const url = pathOrUrl.startsWith("https://") ? pathOrUrl : `${API}${pathOrUrl}`;
  // The user's credentials go with every request: only ever to Bitbucket's API.
  if (!onApi(url)) throw new Error("Bitbucket sent a link outside its API; not following it.");
  let res: Response;
  try {
    res = await doFetch(url, {
      method: opts.method ?? "GET",
      headers: {
        Accept: "application/json",
        Authorization: c.auth,
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const name = (e as Error).name;
    throw new GitError(
      name === "TimeoutError" || name === "AbortError"
        ? "Bitbucket didn't answer in time"
        : `Couldn't reach Bitbucket: ${(e as Error).message}`,
    );
  }
  if (opts.okStatus?.includes(res.status)) return null as T;
  if (res.status === 401)
    throw new GitError(
      "Bitbucket didn't accept the email and API token. Check them in Settings → Integrations.",
    );
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    const msg = apiMessage(body) ?? `${opts.fallback ?? "request failed"} (${res.status})`;
    throw new GitError(
      res.status === 403
        ? `Bitbucket: ${msg}. The API token may be missing a scope.`
        : `Bitbucket: ${msg}`,
    );
  }
  return body as T;
}

type Page<T> = { values?: T[]; next?: string };

async function pages<T>(c: Ctx, path: string, max: number) {
  const out: T[] = [];
  let next: string | undefined = path;
  for (let i = 0; i < max && next; i++) {
    const page: Page<T> = await bb<Page<T>>(c, next);
    out.push(...(page.values ?? []));
    // A next page anywhere but the API (where the credentials would go) isn't followed.
    next = page.next && onApi(page.next) ? page.next : undefined;
  }
  return { rows: out, truncated: Boolean(next) };
}

type BbUser = { nickname?: string; display_name?: string; account_id?: string } | null;
type BbBranchRef = {
  branch?: { name?: string; merge_strategies?: string[]; default_merge_strategy?: string };
  repository?: { full_name?: string } | null;
};
type BbPr = {
  id: number;
  title: string;
  state: string;
  draft?: boolean;
  updated_on: string;
  links?: { html?: { href?: string } };
  author?: BbUser;
  source?: BbBranchRef;
  destination?: BbBranchRef;
};
type BbBranch = {
  name: string;
  target?: { date?: string; author?: { raw?: string; user?: BbUser } | null } | null;
};

const STRATEGY: Record<string, GitHubMergeMethod> = {
  merge_commit: "merge",
  squash: "squash",
  fast_forward: "fast_forward",
};
const BB_STRATEGY: Record<GitHubMergeMethod, string> = {
  merge: "merge_commit",
  squash: "squash",
  fast_forward: "fast_forward",
  rebase: "rebase_merge",
};
const ALL_METHODS: GitHubMergeMethod[] = ["merge", "squash", "fast_forward"];

/** The target branch's allowed strategies, its default first. Exported for tests. */
export function bitbucketMergeMethods(
  branch: BbBranchRef["branch"],
): GitHubMergeMethod[] | undefined {
  const list = (branch?.merge_strategies ?? [])
    .map((s) => STRATEGY[s])
    .filter((m): m is GitHubMergeMethod => Boolean(m));
  if (!list.length) return undefined;
  const first = branch?.default_merge_strategy
    ? STRATEGY[branch.default_merge_strategy]
    : undefined;
  return first && list.includes(first) ? [first, ...list.filter((m) => m !== first)] : list;
}

const login = (u: BbUser | undefined) => u?.nickname ?? u?.display_name ?? null;
const crossRepo = (p: BbPr) =>
  Boolean(
    p.source?.repository?.full_name &&
      p.destination?.repository?.full_name &&
      p.source.repository.full_name !== p.destination.repository.full_name,
  );

function bbPr(p: BbPr): GitHubPrItem {
  return {
    number: p.id,
    title: p.title,
    url: p.links?.html?.href ?? "",
    author: login(p.author),
    draft: Boolean(p.draft),
    updatedAt: p.updated_on,
    head: p.source?.branch?.name ?? "",
    base: p.destination?.branch?.name ?? "",
    crossRepo: crossRepo(p),
    mergeable: "unknown",
    mergeState: "unknown",
    checks: null,
    review: null,
    mergeMethods: bitbucketMergeMethods(p.destination?.branch),
  };
}

const repoPath = (c: Ctx) => `/repositories/${c.slug}`;

export async function bitbucketOverview(
  cwd: string,
  deps?: BitbucketDeps,
): Promise<GitHubOverview> {
  const c = await context(cwd, deps);
  const r = repoPath(c);
  const fullName = `${c.repo.owner}/${c.repo.repo}`;
  const [user, repo, perm, open, done, branches] = await Promise.all([
    bb<NonNullable<BbUser>>(c, "/user", { fallback: "Couldn't read your Bitbucket account" }),
    bb<{ mainbranch?: { name?: string } | null; links?: { html?: { href?: string } } }>(c, r, {
      fallback: "Bitbucket didn't return this repository",
    }),
    // Needs the account scope; when the token can't read it, assume write and let actions say.
    bb<Page<{ permission?: string }>>(
      c,
      `/user/permissions/repositories?q=${encodeURIComponent(`repository.full_name="${fullName}"`)}`,
    ).catch(() => null),
    pages<BbPr>(c, `${r}/pullrequests?state=OPEN&pagelen=50&sort=-updated_on`, 2),
    pages<BbPr>(
      c,
      `${r}/pullrequests?state=MERGED&state=DECLINED&state=SUPERSEDED&pagelen=50&sort=-updated_on`,
      4,
    ),
    pages<BbBranch>(c, `${r}/refs/branches?pagelen=100&sort=-target.date`, 5),
  ]);

  const permission = perm?.values?.[0]?.permission;
  const rows: ForgeBranchRow[] = branches.rows.map((b) => ({
    name: b.name,
    lastCommitAt: b.target?.date ?? null,
    author: login(b.target?.author?.user) ?? b.target?.author?.raw?.replace(/\s*<.*>$/, "") ?? null,
  }));
  const donePrs: ForgeDonePr[] = done.rows.map((p) => ({
    number: p.id,
    title: p.title,
    url: p.links?.html?.href ?? "",
    state: p.state === "MERGED" ? "merged" : "closed",
    author: login(p.author),
    at: p.updated_on,
    head: p.source?.branch?.name ?? "",
    crossRepo: crossRepo(p),
  }));
  return sortForgeOverview(
    {
      forge: "bitbucket",
      repo: repo.links?.html?.href ? { ...c.repo, url: repo.links.html.href } : c.repo,
      viewer: login(user) ?? "",
      defaultBranch: repo.mainbranch?.name ?? null,
      canWrite: permission ? permission === "write" || permission === "admin" : true,
      mergeMethods: ALL_METHODS,
      deleteBranchOnMerge: false,
      truncated: branches.truncated || open.truncated,
    },
    open.rows.map(bbPr),
    rows,
    donePrs,
  );
}

async function mainBranch(c: Ctx): Promise<string | null> {
  try {
    return (
      (await bb<{ mainbranch?: { name?: string } | null }>(c, repoPath(c))).mainbranch?.name ?? null
    );
  } catch {
    return null;
  }
}

async function deleteRemoteBranch(c: Ctx, branch: string): Promise<string | null> {
  try {
    // 404: already gone (closed with "delete source branch") counts as done.
    await bb(c, `${repoPath(c)}/refs/branches/${encodeURIComponent(branch)}`, {
      method: "DELETE",
      okStatus: [204, 404],
      fallback: "Bitbucket refused to delete the branch",
    });
  } catch (e) {
    return (e as Error).message;
  }
  await new Promise<void>((resolve) =>
    execFile("git", ["branch", "-dr", `origin/${branch}`], { cwd: c.cwd, timeout: 5000 }, () =>
      resolve(),
    ),
  );
  return null;
}

export async function bitbucketDeleteBranches(
  cwd: string,
  branches: string[],
  deps?: BitbucketDeps,
): Promise<GitHubBranchDeleteResult> {
  const c = await context(cwd, deps);
  const main = await mainBranch(c);
  const result: GitHubBranchDeleteResult = { deleted: [], failed: [] };
  for (const branch of [...new Set(branches)]) {
    if (branch === main) {
      result.failed.push({ branch, error: "The main branch can't be deleted" });
      continue;
    }
    const error = await deleteRemoteBranch(c, branch);
    if (error) result.failed.push({ branch, error });
    else result.deleted.push(branch);
  }
  return result;
}

async function prOf(c: Ctx, id: number) {
  return bb<BbPr>(c, `${repoPath(c)}/pullrequests/${id}`, {
    fallback: `Couldn't find pull request #${id}`,
  });
}

async function afterPr(c: Ctx, pr: BbPr, deleteBranch: boolean): Promise<GitHubPrActionResult> {
  const head = pr.source?.branch?.name;
  if (!deleteBranch || !head || crossRepo(pr)) return { number: pr.id, branchDeleted: false };
  if (head === (await mainBranch(c))) return { number: pr.id, branchDeleted: false };
  const error = await deleteRemoteBranch(c, head);
  if (error) throw new GitError(`#${pr.id} is done, but its branch wasn't deleted: ${error}`);
  return { number: pr.id, branchDeleted: true };
}

export async function bitbucketDeclinePr(
  cwd: string,
  id: number,
  deleteBranch: boolean,
  deps?: BitbucketDeps,
): Promise<GitHubPrActionResult> {
  const c = await context(cwd, deps);
  const pr = await prOf(c, id);
  if (pr.state === "OPEN")
    await bb(c, `${repoPath(c)}/pullrequests/${id}/decline`, {
      method: "POST",
      fallback: `Couldn't decline #${id}`,
    });
  return afterPr(c, pr, deleteBranch);
}

export async function bitbucketMergePr(
  cwd: string,
  id: number,
  method: GitHubMergeMethod,
  deleteBranch: boolean,
  deps?: BitbucketDeps,
): Promise<GitHubPrActionResult> {
  const c = await context(cwd, deps);
  const pr = await prOf(c, id);
  if (pr.state === "OPEN") {
    const merged = await bb<BbPr | null>(c, `${repoPath(c)}/pullrequests/${id}/merge`, {
      method: "POST",
      body: { merge_strategy: BB_STRATEGY[method], close_source_branch: false },
      okStatus: [202],
      fallback: `Couldn't merge #${id}`,
    });
    // 202: Bitbucket is still merging in the background; deleting the branch now would break it.
    if (!merged) return { number: id, branchDeleted: false };
  }
  return afterPr(c, pr, deleteBranch);
}
