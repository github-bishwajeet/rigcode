import { describe, expect, it } from "vitest";
import { listExternalSessions, SYNC_SOURCES } from "../src/sync/index.js";
import { clip } from "../src/sync/util.js";

describe("sync", () => {
  it("clips titles", () => {
    expect(clip("short")).toBe("short");
    expect(clip("a".repeat(100), 20).endsWith("…")).toBe(true);
  });

  it("lists every source without throwing", () => {
    const result = listExternalSessions(new Set());
    expect(result.sources.map((s) => s.id).sort()).toEqual([...SYNC_SOURCES].sort());
    for (const s of result.sources) {
      expect(s.count).toBeGreaterThanOrEqual(0);
      expect(typeof s.available).toBe("boolean");
    }
    for (const session of result.sessions) {
      expect(session.cwd.length).toBeGreaterThan(0);
      expect(session.title.length).toBeGreaterThan(0);
      expect(SYNC_SOURCES).toContain(session.source);
    }
  });

  it("marks already-imported sessions", () => {
    const first = listExternalSessions(new Set());
    const withId = first.sessions.find((s) => s.sessionId);
    if (!withId?.sessionId) return;
    const second = listExternalSessions(new Set([withId.sessionId]));
    const match = second.sessions.find((s) => s.sessionId === withId.sessionId);
    expect(match?.alreadyImported).toBe(true);
  });
});

describe("Cursor workspace path", () => {
  it("keeps Windows paths whole", async () => {
    const { workspacePathIn } = await import("../src/sync/cursor.js");
    const blob = JSON.stringify({
      content: "Info\nWorkspace Path: C:\\Users\\me\\proj\nOS: win32",
    });
    expect(workspacePathIn(blob)).toBe("C:\\Users\\me\\proj");
    expect(workspacePathIn("Workspace Path: C:\\Users\\me\\proj\nmore")).toBe(
      "C:\\Users\\me\\proj",
    );
    const nested = JSON.stringify({ parts: ["Workspace Path: C:\\Users\\me\\proj\nOS"] });
    expect(workspacePathIn(nested)).toBe("C:\\Users\\me\\proj");
    expect(workspacePathIn(JSON.stringify({ content: "Workspace Path: /home/me/app\n" }))).toBe(
      "/home/me/app",
    );
  });
});

describe("Claude session titles", () => {
  it("skip meta, command and tool-result lines", async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = mkdtempSync(join(tmpdir(), "rig-sync-home-"));
    const old = process.env.HOME;
    process.env.HOME = home;
    try {
      const dir = join(home, ".claude", "projects", "-x");
      mkdirSync(dir, { recursive: true });
      const lines = [
        {
          type: "user",
          cwd: home,
          isMeta: true,
          message: { content: "<local-command-caveat>Caveat: the messages below…" },
        },
        { type: "user", message: { content: "<command-name>/model</command-name>" } },
        {
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] },
        },
        { type: "user", message: { content: "Fix the login bug" } },
      ];
      writeFileSync(join(dir, "abc.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
      const { scanClaude } = await import("../src/sync/claude.js");
      expect(scanClaude().map((s) => s.title)).toEqual(["Fix the login bug"]);
    } finally {
      process.env.HOME = old;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
