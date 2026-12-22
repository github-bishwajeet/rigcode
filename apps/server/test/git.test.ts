import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createWorktree,
  ensureGitRepo,
  gitCommit,
  gitDiff,
  gitStatus,
  parseStatus,
} from "../src/git.js";
import { Orchestrator } from "../src/orchestrator.js";
import { fakeProvider } from "../src/providers/fake.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { Store } from "../src/store.js";

// Isolate from the developer's own Git config.
const saved = { ...process.env };
const home = mkdtempSync(join(tmpdir(), "rig-git-home-"));
const globalConfig = join(home, "gitconfig");
beforeAll(() => {
  writeFileSync(
    globalConfig,
    "[user]\n\tname = Rig Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n",
  );
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(() => {
  process.env = saved;
});

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function repo(commit = true) {
  const dir = mkdtempSync(join(tmpdir(), "rig-git-"));
  sh(dir, "init", "-q");
  if (commit) {
    writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
    writeFileSync(join(dir, "gone.txt"), "bye\n");
    writeFileSync(join(dir, "old name.txt"), "rename me\n");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "init");
  }
  return dir;
}

describe("git status", () => {
  it("reports non-repos without throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rig-norepo-"));
    expect(await gitStatus(dir)).toMatchObject({ isRepo: false, files: [] });
  });

  it("lists modified, deleted, renamed, untracked (in folders, with spaces) files", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "one\nTWO\n");
    rmSync(join(dir, "gone.txt"));
    sh(dir, "mv", "old name.txt", "new name.txt");
    mkdirSync(join(dir, "src/deep"), { recursive: true });
    writeFileSync(join(dir, "src/deep/new file.ts"), "export {}\n");
    const s = await gitStatus(dir);
    expect(s).toMatchObject({
      isRepo: true,
      branch: "main",
      detached: false,
      hasCommits: true,
      upstream: null,
    });
    const byPath = Object.fromEntries(s.files.map((f) => [f.path, f]));
    expect(byPath["a.txt"]).toMatchObject({ kind: "modified", worktree: "M" });
    expect(byPath["gone.txt"]).toMatchObject({ kind: "deleted" });
    expect(byPath["new name.txt"]).toMatchObject({ kind: "renamed", origPath: "old name.txt" });
    expect(byPath["src/deep/new file.ts"]).toMatchObject({ kind: "untracked" });
  });

  it("handles a repo with no commits and a detached HEAD", async () => {
    const fresh = repo(false);
    writeFileSync(join(fresh, "x.txt"), "x\n");
    expect(await gitStatus(fresh)).toMatchObject({
      isRepo: true,
      hasCommits: false,
      branch: "main",
    });
    const dir = repo();
    sh(dir, "checkout", "-q", "--detach");
    expect(await gitStatus(dir)).toMatchObject({ detached: true, branch: null });
  });

  it("parses ahead/behind and conflicts", () => {
    const out = [
      "# branch.oid abc",
      "# branch.head feat",
      "# branch.upstream origin/feat",
      "# branch.ab +2 -3",
      "u UU N... 100644 100644 100644 100644 h1 h2 h3 both.txt",
      "",
    ].join("\0");
    expect(parseStatus(out)).toMatchObject({
      branch: "feat",
      upstream: "origin/feat",
      ahead: 2,
      behind: 3,
      files: [{ path: "both.txt", kind: "conflicted" }],
    });
  });
});

describe("git diff", () => {
  it("diffs modified, new, renamed, and binary files", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "one\nTWO\n");
    writeFileSync(join(dir, "fresh.txt"), "hello\nworld\n");
    writeFileSync(join(dir, "img.bin"), Buffer.from([0, 1, 2, 0, 255]));
    sh(dir, "mv", "old name.txt", "new name.txt");
    expect((await gitDiff(dir, "a.txt")).diff).toMatch(/-two\n\+TWO/);
    expect(await gitDiff(dir, "fresh.txt")).toMatchObject({
      binary: false,
      diff: expect.stringContaining("+hello\n+world"),
    });
    expect(await gitDiff(dir, "img.bin")).toMatchObject({ binary: true });
    expect((await gitDiff(dir, "new name.txt")).diff).toMatch(/rename from old name.txt/);
  });

  it("works before the first commit", async () => {
    const dir = repo(false);
    writeFileSync(join(dir, "x.txt"), "x\n");
    sh(dir, "add", "x.txt");
    expect((await gitDiff(dir, "x.txt")).diff).toMatch(/\+x/);
  });

  it("refuses paths that aren't changed files", async () => {
    const dir = repo();
    await expect(gitDiff(dir, "a.txt")).rejects.toThrow(/no changes/);
    await expect(gitDiff(dir, "../../etc/passwd")).rejects.toThrow(/no changes/);
  });
});

describe("git commit", () => {
  it("commits only the chosen files, including deletions and renames", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "changed\n");
    rmSync(join(dir, "gone.txt"));
    sh(dir, "mv", "old name.txt", "new name.txt");
    writeFileSync(join(dir, "keep-out.txt"), "not this one\n");
    const r = await gitCommit(dir, "  Update a, remove gone, rename  ", [
      "a.txt",
      "gone.txt",
      "new name.txt",
    ]);
    expect(r.summary).toBe("Update a, remove gone, rename");
    expect(r.sha).toMatch(/^[0-9a-f]{7,}$/);
    const left = (await gitStatus(dir)).files.map((f) => f.path);
    expect(left).toEqual(["keep-out.txt"]);
  });

  it("leaves other staged work alone", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "changed\n");
    writeFileSync(join(dir, "staged.txt"), "staged by the user\n");
    sh(dir, "add", "staged.txt");
    await gitCommit(dir, "only a", ["a.txt"]);
    expect((await gitStatus(dir)).files).toMatchObject([{ path: "staged.txt", index: "A" }]);
  });

  it("commits everything when no paths are given, even before the first commit", async () => {
    const dir = repo(false);
    writeFileSync(join(dir, "x.txt"), "x\n");
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d/y.txt"), "y\n");
    await gitCommit(dir, "first", []);
    expect((await gitStatus(dir)).files).toEqual([]);
    expect(sh(dir, "log", "--oneline").trim().split("\n")).toHaveLength(1);
  });

  it("rejects empty messages, nothing to commit, unknown or escaping paths", async () => {
    const dir = repo();
    await expect(gitCommit(dir, "   ", [])).rejects.toThrow(/commit message/);
    await expect(gitCommit(dir, "msg", [])).rejects.toThrow(/nothing to commit/);
    writeFileSync(join(dir, "a.txt"), "changed\n");
    await expect(gitCommit(dir, "msg", ["../outside.txt"])).rejects.toThrow(/no changes to commit/);
    await expect(gitCommit(dir, "msg", ["a.txt", "nope.txt"])).rejects.toThrow(
      /no changes to commit/,
    );
    // Nothing was committed by the failed attempts.
    expect(sh(dir, "log", "--oneline").trim().split("\n")).toHaveLength(1);
  });

  it("explains a missing Git identity and a failing hook", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "changed\n");
    const empty = join(home, "empty-config");
    writeFileSync(empty, "");
    process.env.GIT_CONFIG_GLOBAL = empty;
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    process.env.GIT_AUTHOR_NAME = "";
    try {
      sh(dir, "config", "user.useConfigOnly", "true");
      await expect(gitCommit(dir, "msg", ["a.txt"])).rejects.toThrow(/doesn't know who you are/);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = globalConfig;
      process.env.HOME = savedHome;
      delete process.env.GIT_AUTHOR_NAME;
      sh(dir, "config", "--unset", "user.useConfigOnly");
    }
    writeFileSync(
      join(dir, ".git/hooks/pre-commit"),
      "#!/bin/sh\necho 'lint failed: fix foo.ts' >&2\nexit 1\n",
      { mode: 0o755 },
    );
    await expect(gitCommit(dir, "msg", ["a.txt"])).rejects.toThrow(/lint failed: fix foo.ts/);
  });

  it("refuses to commit with unresolved conflicts", async () => {
    const dir = repo();
    sh(dir, "checkout", "-qb", "other");
    writeFileSync(join(dir, "a.txt"), "other\n");
    sh(dir, "commit", "-qam", "other");
    sh(dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "a.txt"), "main\n");
    sh(dir, "commit", "-qam", "main");
    try {
      sh(dir, "merge", "other");
    } catch {}
    await expect(gitCommit(dir, "msg", [])).rejects.toThrow(/conflict markers/);
  });
});

describe("a project in a subfolder of a repo", () => {
  it("shows diffs and commits changes", async () => {
    const dir = repo();
    const sub = join(dir, "apps", "web");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "x.txt"), "one\n");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "sub");
    writeFileSync(join(sub, "x.txt"), "two\n");
    writeFileSync(join(sub, "new.txt"), "fresh\n");
    const status = await gitStatus(sub);
    const paths = status.files.map((f) => f.path).sort();
    expect(paths).toEqual(["apps/web/new.txt", "apps/web/x.txt"]);
    expect((await gitDiff(sub, "apps/web/x.txt")).diff).toMatch(/^\+two$/m);
    expect((await gitDiff(sub, "apps/web/new.txt")).diff).toMatch(/^\+fresh$/m);
    await gitCommit(sub, "only x", ["apps/web/x.txt"]);
    expect(sh(dir, "log", "-1", "--format=%s").trim()).toBe("only x");
    expect((await gitStatus(sub)).files.map((f) => f.path)).toEqual(["apps/web/new.txt"]);
  });
});

describe("git commands via the orchestrator", () => {
  it("blocks commits while an agent works in the project", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "changed\n");
    const store = new Store(join(mkdtempSync(join(tmpdir(), "rig-db-")), "t.db"));
    const orch = new Orchestrator(
      store,
      new ProviderRegistry({ claude: fakeProvider }, []),
      () => {},
    );
    const p = (await orch.handle({ type: "project.add", path: dir })) as { id: string };
    const t = (await orch.handle({ type: "thread.create", projectId: p.id })) as { id: string };
    await orch.handle({ type: "turn.send", threadId: t.id, text: "slow" });
    await expect(
      orch.handle({ type: "git.commit", projectId: p.id, message: "m", paths: [] }),
    ).rejects.toThrow(/agent is working/);
    await orch.handle({ type: "turn.interrupt", threadId: t.id });
    await orch.shutdown();
    expect(
      await orch.handle({ type: "git.commit", projectId: p.id, message: "m", paths: [] }),
    ).toMatchObject({ summary: "m" });
    await expect(orch.handle({ type: "git.diff", projectId: p.id, path: "a.txt" })).rejects.toThrow(
      /no changes/,
    );
  });
});

describe("worktree per thread", () => {
  async function setupWt() {
    const dir = repo();
    const data = mkdtempSync(join(tmpdir(), "rig-wt-data-"));
    const store = new Store(join(data, "t.db"));
    const orch = new Orchestrator(
      store,
      new ProviderRegistry({ claude: fakeProvider }, []),
      () => {},
      {
        worktreeRoot: join(data, "worktrees"),
      },
    );
    const p = (await orch.handle({ type: "project.add", path: dir })) as { id: string };
    const newThread = async () => {
      const t = (await orch.handle({ type: "thread.create", projectId: p.id })) as { id: string };
      // createThread defaults to auto; approval waits need ask.
      await orch.handle({ type: "thread.setMode", threadId: t.id, mode: "ask" });
      return t;
    };
    const enable = async (id: string) =>
      (await orch.handle({ type: "thread.setWorktree", threadId: id, enabled: true })) as {
        worktree: { path: string; branch: string; baseBranch: string | null };
      };
    const idle = async (id: string) => {
      for (let i = 0; i < 300 && orch.isRunning(id); i++)
        await new Promise((r) => setTimeout(r, 10));
    };
    return { dir, data, store, orch, projectId: p.id, newThread, enable, idle };
  }
  const exists = (p: string) => {
    try {
      return !!statSync(p);
    } catch {
      return false;
    }
  };

  it("creates an isolated checkout on its own branch, and the agent runs inside it", async () => {
    const c = await setupWt();
    const t = await c.newThread();
    const { worktree } = await c.enable(t.id);
    expect(worktree).toMatchObject({
      branch: expect.stringMatching(/^rig\//),
      baseBranch: "main",
    });
    expect(exists(join(worktree.path, "a.txt"))).toBe(true);
    await c.orch.handle({ type: "turn.send", threadId: t.id, text: "use a tool" });
    let req: { input: { file_path: string } } | undefined;
    for (let i = 0; i < 200 && !req; i++) {
      req = c.store.eventsAfter(t.id, 0).find((e) => e.type === "approval.requested") as typeof req;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(req?.input.file_path.startsWith(worktree.path)).toBe(true);
    await c.orch.shutdown();
  });

  it("turns a thread's worktree off and on again (reusing its branch)", async () => {
    const c = await setupWt();
    const t = await c.newThread();
    const first = await c.enable(t.id);
    await c.orch.handle({ type: "thread.setWorktree", threadId: t.id, enabled: false });
    expect(exists(first.worktree.path)).toBe(false);
    // The project moved on meanwhile: the reused branch starts from the new HEAD.
    writeFileSync(join(c.dir, "new.txt"), "x\n");
    sh(c.dir, "add", "-A");
    sh(c.dir, "commit", "-qm", "later");
    const again = await c.enable(t.id);
    expect(again.worktree.branch).toBe(first.worktree.branch);
    expect(exists(join(again.worktree.path, "new.txt"))).toBe(true);
    await c.orch.shutdown();
  });

  it("doesn't leave a branch behind when adding the worktree fails", async () => {
    const dir = repo();
    const root = mkdtempSync(join(tmpdir(), "rig-wt-root-"));
    // A non-empty folder where the worktree should go makes `worktree add` fail.
    mkdirSync(join(root, "taken"));
    writeFileSync(join(root, "taken", "file"), "x");
    await expect(createWorktree(dir, root, "taken")).rejects.toThrow();
    expect(sh(dir, "branch", "--list", "rig/taken").trim()).toBe("");
    // Once the folder is free, the same name works.
    rmSync(join(root, "taken"), { recursive: true });
    await expect(createWorktree(dir, root, "taken")).resolves.toMatchObject({
      branch: "rig/taken",
    });
  });

  it("refuses a leftover branch that another worktree has checked out", async () => {
    const dir = repo();
    const root = mkdtempSync(join(tmpdir(), "rig-wt-root-"));
    await createWorktree(dir, root, "busy");
    await expect(createWorktree(dir, join(root, "other"), "busy")).rejects.toThrow(
      /already exists/,
    );
  });

  it("says a folder is missing instead of blaming Git", async () => {
    await expect(gitStatus(join(tmpdir(), "rig-no-such-folder-xyz"))).rejects.toThrow(
      /doesn't exist anymore/,
    );
  });

  it("keeps changes and commits separate from the project folder", async () => {
    const c = await setupWt();
    const t = await c.newThread();
    const { worktree } = await c.enable(t.id);
    writeFileSync(join(worktree.path, "a.txt"), "changed in worktree\n");
    const inWt = (await c.orch.handle({
      type: "git.status",
      projectId: c.projectId,
      threadId: t.id,
    })) as { files: unknown[] };
    const inProject = (await c.orch.handle({ type: "git.status", projectId: c.projectId })) as {
      files: unknown[];
    };
    expect(inWt.files).toHaveLength(1);
    expect(inProject.files).toHaveLength(0);
    await c.orch.handle({
      type: "git.commit",
      projectId: c.projectId,
      threadId: t.id,
      message: "wt work",
      paths: [],
    });
    expect(sh(c.dir, "log", "--format=%s", "-1", worktree.branch).trim()).toBe("wt work");
    expect(sh(c.dir, "log", "--format=%s", "-1", "main").trim()).toBe("init");
  });

  it("deleting a thread removes a clean worktree but keeps a dirty one, and always keeps the branch", async () => {
    const c = await setupWt();
    const clean = await c.newThread();
    const a = (await c.enable(clean.id)).worktree;
    expect(await c.orch.handle({ type: "thread.delete", threadId: clean.id })).toEqual({
      note: null,
    });
    expect(exists(a.path)).toBe(false);
    expect(sh(c.dir, "branch", "--list", a.branch).trim()).toContain(a.branch);

    const dirty = await c.newThread();
    const b = (await c.enable(dirty.id)).worktree;
    writeFileSync(join(b.path, "wip.txt"), "unsaved\n");
    const r = (await c.orch.handle({ type: "thread.delete", threadId: dirty.id })) as {
      note: string;
    };
    expect(r.note).toMatch(/Kept the worktree .* 1 uncommitted change/);
    expect(exists(join(b.path, "wip.txt"))).toBe(true);
  });

  it("recreates a missing worktree folder from its branch, with a notice", async () => {
    const c = await setupWt();
    const t = await c.newThread();
    const { worktree } = await c.enable(t.id);
    writeFileSync(join(worktree.path, "a.txt"), "committed in wt\n");
    await c.orch.handle({
      type: "git.commit",
      projectId: c.projectId,
      threadId: t.id,
      message: "save",
      paths: [],
    });
    rmSync(worktree.path, { recursive: true, force: true });
    await c.orch.handle({ type: "turn.send", threadId: t.id, text: "hi" });
    await c.idle(t.id);
    const evs = c.store.eventsAfter(t.id, 0);
    expect(evs.find((e) => e.type === "notice")).toMatchObject({
      text: expect.stringMatching(/recreated it from branch/),
    });
    expect(evs.at(-1)).toMatchObject({ outcome: "success" });
    expect(readFileSync(join(worktree.path, "a.txt"), "utf8")).toBe("committed in wt\n");
  });

  it("fails the turn clearly when the worktree branch is gone too", async () => {
    const c = await setupWt();
    const t = await c.newThread();
    const { worktree } = await c.enable(t.id);
    rmSync(worktree.path, { recursive: true, force: true });
    sh(c.dir, "worktree", "prune");
    sh(c.dir, "branch", "-D", worktree.branch);
    await c.orch.handle({ type: "turn.send", threadId: t.id, text: "hi" });
    await c.idle(t.id);
    expect(c.store.eventsAfter(t.id, 0).at(-1)).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/no longer exists/),
    });
  });

  it("only changes before the first message", async () => {
    const c = await setupWt();
    const t = await c.newThread();
    const { worktree } = await c.enable(t.id);
    expect(
      await c.orch.handle({ type: "thread.setWorktree", threadId: t.id, enabled: false }),
    ).toMatchObject({ worktree: null });
    expect(exists(worktree.path)).toBe(false);
    await c.orch.handle({ type: "turn.send", threadId: t.id, text: "hi" });
    await c.idle(t.id);
    await expect(c.enable(t.id)).rejects.toThrow(/before its first message/);
  });

  it("initializes git (and an empty commit) when enabling a worktree on a plain folder", async () => {
    const c = await setupWt();
    for (const path of [mkdtempSync(join(tmpdir(), "rig-plain-")), repo(false)]) {
      const p = (await c.orch.handle({ type: "project.add", path })) as { id: string };
      const th = (await c.orch.handle({ type: "thread.create", projectId: p.id })) as {
        id: string;
      };
      const enabled = (await c.enable(th.id)) as {
        worktree: { path: string; branch: string } | null;
      };
      expect(enabled.worktree?.branch).toMatch(/^rig\//);
      expect(await gitStatus(path)).toMatchObject({ isRepo: true, hasCommits: true });
      expect(exists(enabled.worktree!.path)).toBe(true);
    }
  });
});

describe("ensureGitRepo", () => {
  it("inits a plain folder and can add an empty first commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rig-ensure-"));
    expect(await ensureGitRepo(dir)).toMatchObject({ isRepo: true, hasCommits: false });
    expect(await ensureGitRepo(dir, { emptyCommit: true })).toMatchObject({
      isRepo: true,
      hasCommits: true,
    });
    // Idempotent.
    expect(await ensureGitRepo(dir, { emptyCommit: true })).toMatchObject({
      isRepo: true,
      hasCommits: true,
    });
  });
});

describe("merging a worktree thread back", () => {
  async function setupMerge() {
    const dir = repo();
    const data = mkdtempSync(join(tmpdir(), "rig-merge-data-"));
    const store = new Store(join(data, "t.db"));
    const orch = new Orchestrator(
      store,
      new ProviderRegistry({ claude: fakeProvider }, []),
      () => {},
      { worktreeRoot: join(data, "worktrees") },
    );
    const p = (await orch.handle({ type: "project.add", path: dir })) as { id: string };
    const t = (await orch.handle({ type: "thread.create", projectId: p.id })) as { id: string };
    const { worktree: wt } = (await orch.handle({
      type: "thread.setWorktree",
      threadId: t.id,
      enabled: true,
    })) as { worktree: { path: string; branch: string } };
    const h = (cmd: Record<string, unknown>) =>
      orch.handle({ projectId: p.id, threadId: t.id, ...cmd } as never) as Promise<
        Record<string, unknown>
      >;
    const commitIn = async (cwd: string, file: string, text: string, msg: string) => {
      writeFileSync(join(cwd, file), text);
      sh(cwd, "add", "-A");
      sh(cwd, "commit", "-qm", msg);
    };
    return { dir, wt, orch, h, commitIn, threadId: t.id, projectId: p.id };
  }

  it("reports ahead/behind, merges into the base with --no-ff, then shows 0 ahead", async () => {
    const c = await setupMerge();
    await c.h({ type: "git.commit", message: "wt one", paths: [] }).catch(() => {});
    writeFileSync(join(c.wt.path, "feature.txt"), "new\n");
    await c.h({ type: "git.commit", message: "add feature", paths: [] });
    await c.commitIn(c.dir, "main.txt", "main side\n", "main moved");
    expect((await c.h({ type: "git.status" })).worktree).toMatchObject({
      base: "main",
      ahead: 1,
      behind: 1,
    });
    const r = await c.h({ type: "git.mergeIntoBase" });
    expect(r).toMatchObject({ into: "main", commits: 1 });
    expect(sh(c.dir, "log", "-1", "--format=%s%n%P").split("\n")[1]?.split(" ")).toHaveLength(2);
    expect(readFileSync(join(c.dir, "feature.txt"), "utf8")).toBe("new\n");
    expect((await c.h({ type: "git.status" })).worktree).toMatchObject({ ahead: 0, behind: 2 });
    await expect(c.h({ type: "git.mergeIntoBase" })).rejects.toThrow(/Nothing to merge/);
  });

  it("refuses with uncommitted work, a dirty project folder, or the wrong branch checked out", async () => {
    const c = await setupMerge();
    writeFileSync(join(c.wt.path, "wip.txt"), "x\n");
    await expect(c.h({ type: "git.mergeIntoBase" })).rejects.toThrow(/1 uncommitted change/);
    await c.h({ type: "git.commit", message: "wip", paths: [] });
    writeFileSync(join(c.dir, "a.txt"), "user edit\n");
    await expect(c.h({ type: "git.mergeIntoBase" })).rejects.toThrow(
      /project folder has uncommitted changes \(a.txt\)/,
    );
    sh(c.dir, "checkout", "-q", "--", "a.txt");
    writeFileSync(join(c.dir, "untracked-ok.txt"), "fine\n");
    sh(c.dir, "checkout", "-qb", "elsewhere");
    await expect(c.h({ type: "git.mergeIntoBase" })).rejects.toThrow(
      /branched from main, but the project folder is on elsewhere/,
    );
    sh(c.dir, "checkout", "-q", "main");
    expect(await c.h({ type: "git.mergeIntoBase" })).toMatchObject({ into: "main" });
  });

  it("aborts a conflicting merge and leaves the project folder untouched", async () => {
    const c = await setupMerge();
    await c.commitIn(c.wt.path, "a.txt", "thread version\n", "thread edit");
    await c.commitIn(c.dir, "a.txt", "main version\n", "main edit");
    const head = sh(c.dir, "rev-parse", "HEAD");
    await expect(c.h({ type: "git.mergeIntoBase" })).rejects.toThrow(
      /would conflict in a.txt, so nothing was changed/,
    );
    expect(sh(c.dir, "rev-parse", "HEAD")).toBe(head);
    expect(sh(c.dir, "status", "--porcelain")).toBe("");
  });

  it("update from base: conflicts stay in the worktree, then commit finishes the merge", async () => {
    const c = await setupMerge();
    await c.commitIn(c.wt.path, "a.txt", "thread version\n", "thread edit");
    await c.commitIn(c.dir, "a.txt", "main version\n", "main edit");
    await c.commitIn(c.dir, "other.txt", "clean\n", "main other");
    const r = await c.h({ type: "git.updateFromBase" });
    expect(r).toMatchObject({ from: "main", commits: 2, conflicts: ["a.txt"] });
    const st = await c.h({ type: "git.status" });
    expect(st.merging).toBe(true);
    // Partial commits and unresolved markers are refused.
    await expect(c.h({ type: "git.commit", message: "m", paths: ["a.txt"] })).rejects.toThrow(
      /every changed file/,
    );
    await expect(c.h({ type: "git.commit", message: "m", paths: [] })).rejects.toThrow(
      /conflict markers .* in a.txt/,
    );
    writeFileSync(join(c.wt.path, "a.txt"), "both versions\n");
    await c.h({ type: "git.commit", message: "Merge main", paths: [] });
    const after = await c.h({ type: "git.status" });
    expect(after).toMatchObject({ merging: false, files: [] });
    expect(after.worktree).toMatchObject({ behind: 0, ahead: 2 });
    // And now the merge back is clean.
    expect(await c.h({ type: "git.mergeIntoBase" })).toMatchObject({ into: "main" });
    expect(readFileSync(join(c.dir, "a.txt"), "utf8")).toBe("both versions\n");
  });

  it("abort merge restores the worktree; update refuses when already up to date", async () => {
    const c = await setupMerge();
    await expect(c.h({ type: "git.updateFromBase" })).rejects.toThrow(/Already up to date/);
    await expect(c.h({ type: "git.abortMerge" })).rejects.toThrow(/no merge in progress/);
    await c.commitIn(c.wt.path, "a.txt", "thread\n", "t");
    await c.commitIn(c.dir, "a.txt", "main\n", "m");
    await c.h({ type: "git.updateFromBase" });
    await expect(c.h({ type: "git.mergeIntoBase" })).rejects.toThrow(/uncommitted change|merge/);
    await c.h({ type: "git.abortMerge" });
    expect(await c.h({ type: "git.status" })).toMatchObject({ merging: false, files: [] });
    expect(readFileSync(join(c.wt.path, "a.txt"), "utf8")).toBe("thread\n");
  });

  it("refuses while the thread's agent is running, and for threads without a worktree", async () => {
    const c = await setupMerge();
    await c.orch.handle({ type: "turn.send", threadId: c.threadId, text: "slow" });
    await expect(c.h({ type: "git.mergeIntoBase" })).rejects.toThrow(
      /agent is working in this worktree/,
    );
    await c.orch.handle({ type: "turn.interrupt", threadId: c.threadId });
    await c.orch.shutdown();
    const plain = (await c.orch.handle({ type: "thread.create", projectId: c.projectId })) as {
      id: string;
    };
    await expect(c.orch.handle({ type: "git.mergeIntoBase", threadId: plain.id })).rejects.toThrow(
      /doesn't have its own worktree/,
    );
  });

  it("serializes concurrent Git writes on one repository", async () => {
    const c = await setupMerge();
    writeFileSync(join(c.dir, "x.txt"), "x\n");
    writeFileSync(join(c.dir, "y.txt"), "y\n");
    const results = await Promise.allSettled([
      c.orch.handle({ type: "git.commit", projectId: c.projectId, message: "x", paths: ["x.txt"] }),
      c.orch.handle({ type: "git.commit", projectId: c.projectId, message: "y", paths: ["y.txt"] }),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(sh(c.dir, "log", "--format=%s", "-2").trim().split("\n").sort()).toEqual(["x", "y"]);
  });
});
