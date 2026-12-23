import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { importSessionFiles } from "../src/cloud/sessions.js";
import {
  buildSnapshot,
  claudeProjectDir,
  dropSecretHunks,
  looksSecret,
  redactSecrets,
  type ThreadsFile,
} from "../src/cloud/snapshot.js";
import { devcontainerJson, startSh } from "../src/cloud/templates.js";
import { Store } from "../src/store.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).toString();

describe("secrets stay home", () => {
  it("spots secret files and credentials in text", () => {
    for (const f of [
      ".env",
      "app/.env.local",
      "id_ed25519",
      "certs/server.pem",
      "credentials.json",
    ])
      expect(looksSecret(f)).toBe(true);
    for (const f of ["src/env.ts", "README.md", "environment.md"])
      expect(looksSecret(f)).toBe(false);
    expect(looksSecret("x.txt", "token: ghp_0123456789abcdefghijklmnopqrstuvwxyzAB")).toBe(true);
    expect(looksSecret("x.txt", "-----BEGIN OPENSSH PRIVATE KEY-----")).toBe(true);
    expect(looksSecret("x.txt", "just some notes")).toBe(false);
    // Assembled here so no key-shaped text sits in the repo (GitHub's push protection).
    const fill = "x".repeat(40);
    for (const key of [
      `lin_${"api"}_${fill}`,
      `ATA${"TT"}3x${fill}`,
      `h${"f"}_${fill}`,
      `xa${"pp"}-1-A0123456789-${fill}`,
      `sk_${"test"}_${fill}`,
    ])
      expect(redactSecrets(`my key is ${key} ok`)).toBe("my key is [removed by Rig] ok");
    expect(redactSecrets("the lin_api_… prefix")).toBe("the lin_api_… prefix");
  });

  it("drops only the files whose changes add a secret", () => {
    const patch = [
      "diff --git a/ok.js b/ok.js",
      "--- a/ok.js",
      "+++ b/ok.js",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/config.js b/config.js",
      "--- a/config.js",
      "+++ b/config.js",
      "@@ -1 +1 @@",
      "-x",
      "+const key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz';",
      "",
    ].join("\n");
    const r = dropSecretHunks(patch);
    expect(r.dropped).toEqual(["config.js"]);
    expect(r.patch).toContain("ok.js");
    expect(r.patch).not.toContain("sk-ant");
  });

  it("redacts credentials quoted in transcripts", () => {
    expect(redactSecrets(`cat .env → ${"AKIA"}${"Q".repeat(16)} done`)).toBe(
      "cat .env → [removed by Rig] done",
    );
  });
});

describe("snapshot", () => {
  it("carries uncommitted work, untracked text files, threads and Claude sessions", async () => {
    const repo = mkdtempSync(join(tmpdir(), "rig-snap-repo-"));
    const home = mkdtempSync(join(tmpdir(), "rig-snap-home-"));
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.js"), "one\n");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "first");
    writeFileSync(join(repo, "a.js"), "one\ntwo\n");
    writeFileSync(join(repo, "notes.txt"), "remember this\n");
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, "node_modules", "big.js"), "x");
    writeFileSync(join(repo, "logo.bin"), Buffer.from([0, 1, 2, 3]));

    const store = new Store(":memory:");
    const project = store.addProject("app", repo);
    const thread = store.createThread(project.id, "claude", null);
    store.updateThread(thread.id, { sessionId: "sess-1" });
    store.appendEvent(thread.id, { type: "user.message", text: "hi" });
    const sessions = join(home, ".claude", "projects", claudeProjectDir(repo));
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "sess-1.jsonl"), '{"type":"user"}\n');
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "CLAUDE.md"), "Be brief.\n");

    const out = mkdtempSync(join(tmpdir(), "rig-snap-out-"));
    const meta = await buildSnapshot({
      store,
      project,
      out,
      source: { kind: "github", owner: "me", repo: "app", account: "me" },
      computer: "Test Mac",
      ackCloudExport: null,
      idleMinutes: 15,
      home,
    });
    expect(meta.git).toMatchObject({ branch: "main", wip: true, untracked: 1, unpushed: 1 });
    expect(readFileSync(join(out, "git", "wip.patch"), "utf8")).toContain("+two");
    expect(existsSync(join(out, "git", "untracked", "notes.txt"))).toBe(true);
    expect(existsSync(join(out, "git", "untracked", ".env"))).toBe(false);
    expect(existsSync(join(out, "git", "untracked", "logo.bin"))).toBe(false);
    expect(existsSync(join(out, "git", "unpushed.bundle"))).toBe(true);
    expect(meta.skipped.some((s) => s.startsWith(".env"))).toBe(true);
    const threads = JSON.parse(readFileSync(join(out, "threads.json"), "utf8")) as ThreadsFile;
    expect(threads.threads[0]?.events.map((e) => e.type)).toEqual(["user.message"]);
    expect(existsSync(join(out, "sessions", "claude", "sess-1.jsonl"))).toBe(true);
    expect(readFileSync(join(out, "context", "claude", "CLAUDE.md"), "utf8")).toBe("Be brief.\n");
    expect(readFileSync(join(out, "context", "computer.md"), "utf8")).toContain("# Test Mac");
  });
});

describe("threads between computers", () => {
  it("imports a thread and only the events it doesn't have, keeping seq", () => {
    const a = new Store(":memory:");
    const b = new Store(":memory:");
    const pa = a.addProject("app", "/a");
    const pb = b.addProject("app", "/b");
    const t = a.createThread(pa.id, "codex", null);
    a.appendEvent(t.id, { type: "user.message", text: "one" });
    a.appendEvent(t.id, { type: "assistant.text", text: "two" });
    const thread = a.getThread(t.id);
    if (!thread) throw new Error("no thread");
    b.importThread(thread, pb.id, a.eventsAfter(t.id, 0));
    expect(b.eventsAfter(t.id, 0).map((e) => [e.seq, e.type])).toEqual([
      [1, "user.message"],
      [2, "assistant.text"],
    ]);
    a.appendEvent(t.id, { type: "user.message", text: "three" });
    const later = a.getThread(t.id);
    if (!later) throw new Error("no thread");
    // Everything again: the ones b has are skipped.
    b.importThread(later, pb.id, a.eventsAfter(t.id, 0));
    expect(b.getThread(t.id)?.lastSeq).toBe(3);
    expect(b.eventsAfter(t.id, 2).map((e) => e.type)).toEqual(["user.message"]);
    expect(b.getThread(t.id)?.projectId).toBe(pb.id);
  });

  it("puts session files where Claude Code and Codex look for them", () => {
    const dir = mkdtempSync(join(tmpdir(), "rig-sess-"));
    const home = mkdtempSync(join(tmpdir(), "rig-home-"));
    mkdirSync(join(dir, "claude"), { recursive: true });
    mkdirSync(join(dir, "codex"), { recursive: true });
    writeFileSync(join(dir, "claude", "abc.jsonl"), "{}\n");
    writeFileSync(join(dir, "codex", "rollout-2026-12-17T10-00-00-xyz.jsonl"), "{}\n");
    importSessionFiles(dir, "/workspaces/app", home);
    expect(existsSync(join(home, ".claude", "projects", "-workspaces-app", "abc.jsonl"))).toBe(
      true,
    );
    expect(
      existsSync(
        join(
          home,
          ".codex",
          "sessions",
          "2026",
          "12",
          "17",
          "rollout-2026-12-17T10-00-00-xyz.jsonl",
        ),
      ),
    ).toBe(true);
  });
});

describe("codespace files", () => {
  it("starts Rig on every start and keeps it running", () => {
    const dc = JSON.parse(devcontainerJson()) as Record<string, unknown>;
    expect(Object.keys(dc.features as object)).toContain("./rig");
    const sh = startSh();
    expect(sh).toContain("flock -n 9");
    expect(sh).toContain("RIG_CLOUD=1");
    expect(sh).toContain('[ "$code" = 75 ]');
  });
});
