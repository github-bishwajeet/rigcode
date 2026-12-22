import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPr, githubStatus, withRepo } from "../src/github.js";

// A fork checkout: origin is the user's fork, upstream the original. A fake `gh` records its
// arguments, and pushes go to a local bare repo, so nothing reaches GitHub.
let root: string;
let repo: string;
let log: string;
const oldPath = process.env.PATH;
const oldData = process.env.RIG_DATA_DIR;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const ghCalls = () =>
  readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as string[]);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rig-gh-pr-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  log = join(root, "gh.log");
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "pr" && args[1] === "create") { console.log("https://github.com/me/app/pull/1"); process.exit(0); }
if (args[0] === "pr" && args[1] === "view") process.exit(1);
process.exit(0);
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${oldPath}`;
  process.env.RIG_DATA_DIR = join(root, "data");

  const bare = join(root, "fork.git");
  git(root, "init", "--bare", "-q", bare);
  repo = join(root, "app");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "T");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  git(repo, "remote", "add", "origin", "https://github.com/me/app.git");
  git(repo, "remote", "set-url", "--push", "origin", bare);
  git(repo, "remote", "add", "upstream", "https://github.com/up/app.git");
  git(repo, "checkout", "-q", "-b", "feature");
});

afterAll(() => {
  process.env.PATH = oldPath;
  if (oldData === undefined) delete process.env.RIG_DATA_DIR;
  else process.env.RIG_DATA_DIR = oldData;
  rmSync(root, { recursive: true, force: true });
});

const opts = { title: "T", body: "B", base: "main", draft: false };

describe("pull requests in a fork", () => {
  it("names the repo for gh, so it doesn't pick the upstream remote", async () => {
    writeFileSync(log, "");
    await createPr(repo, opts);
    const create = ghCalls().find((a) => a[0] === "pr" && a[1] === "create") as string[];
    expect(create.slice(create.indexOf("--repo"), create.indexOf("--repo") + 2)).toEqual([
      "--repo",
      "me/app",
    ]);
    expect(create[create.indexOf("--head") + 1]).toBe("feature");
  });

  it("uses owner:branch when the PR goes to another repo than the one pushed to", async () => {
    writeFileSync(log, "");
    await withRepo({ owner: "up", repo: "app" }, () => createPr(repo, opts));
    const create = ghCalls().find((a) => a[0] === "pr" && a[1] === "create") as string[];
    expect(create[create.indexOf("--repo") + 1]).toBe("up/app");
    expect(create[create.indexOf("--head") + 1]).toBe("me:feature");
  });

  it("looks up the branch's PR in the project's own repo", async () => {
    writeFileSync(log, "");
    await githubStatus(repo);
    const view = ghCalls().find((a) => a[0] === "pr" && a[1] === "view") as string[];
    expect(view[view.indexOf("--repo") + 1]).toBe("me/app");
  });

  it("refuses the base branch before pushing it", async () => {
    git(repo, "checkout", "-q", "main");
    try {
      await expect(createPr(repo, opts)).rejects.toThrow(/base branch/);
      expect(git(join(root, "fork.git"), "branch", "--list", "main").trim()).toBe("");
    } finally {
      git(repo, "checkout", "-q", "feature");
    }
  });
});
