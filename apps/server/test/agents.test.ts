import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { compareVersions, findBinary, parseVersion } from "../src/agents/detect.js";
import { JsonRpcPeer, METHOD_NOT_FOUND, RpcError } from "../src/agents/json-rpc.js";
import {
  AgentProcess,
  killTreeWindows,
  lineSplitter,
  MAX_LINE_BYTES,
} from "../src/agents/process.js";
import { fakeProvider } from "../src/providers/fake.js";
import { cliDetector, ProviderRegistry } from "../src/providers/registry.js";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const procs: AgentProcess[] = [];
afterEach(async () => {
  await Promise.all(procs.splice(0).map((p) => p.stop(200)));
});

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (cond: () => boolean, ms = 3000) => {
  for (let t = 0; t < ms && !cond(); t += 20) await new Promise((r) => setTimeout(r, 20));
  return cond();
};

/** Starts the fake agent wired to a JSON-RPC peer. */
function startAgent(extraArgs: string[] = [], onRequest?: (m: string, p: unknown) => unknown) {
  const warnings: string[] = [];
  const notes: unknown[] = [];
  let peer!: JsonRpcPeer;
  const proc = new AgentProcess({
    command: process.execPath,
    args: [FAKE_AGENT, ...extraArgs],
    cwd: tmpdir(),
    onLine: (l) => peer.receive(l),
  });
  procs.push(proc);
  peer = new JsonRpcPeer({
    send: (l) => proc.write(l),
    onRequest,
    onNotification: (_m, p) => notes.push(p),
    onWarning: (w) => warnings.push(w),
    jsonrpcField: true,
    defaultTimeoutMs: 5000,
  });
  void proc.exited.then((e) => peer.close(new Error(`agent exited (${e.code ?? e.signal})`)));
  return { proc, peer, warnings, notes };
}

describe("killTreeWindows", () => {
  it("kills the whole tree, forcing it unless it's a polite SIGTERM", () => {
    const calls: string[][] = [];
    const run = ((cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return {};
    }) as unknown as typeof import("node:child_process").spawnSync;
    killTreeWindows(42, "SIGTERM", run);
    killTreeWindows(42, "SIGKILL", run);
    expect(calls).toEqual([
      ["taskkill", "/pid", "42", "/T"],
      ["taskkill", "/pid", "42", "/T", "/F"],
    ]);
  });
});

describe("lineSplitter", () => {
  it("joins partial chunks, strips CRLF, and skips blank lines", () => {
    const lines: string[] = [];
    const feed = lineSplitter(
      (l) => lines.push(l),
      () => {},
    );
    feed('{"a":');
    feed("1}\r\n\n");
    feed("two\nthr");
    feed("ee\n");
    expect(lines).toEqual(['{"a":1}', "two", "three"]);
  });

  it("keeps multi-byte characters split across chunks intact", () => {
    const lines: string[] = [];
    const feed = lineSplitter(
      (l) => lines.push(l),
      () => {},
    );
    const bytes = Buffer.from('{"t":"héllo ✓ 日本 🎉"}\nnext ✓', "utf8");
    // Feed one byte at a time: every multi-byte character is split.
    for (let i = 0; i < bytes.length; i++) feed(bytes.subarray(i, i + 1));
    feed.flush();
    expect(lines).toEqual(['{"t":"héllo ✓ 日本 🎉"}', "next ✓"]);
  });

  it("flushes a final line without a trailing newline", () => {
    const lines: string[] = [];
    const feed = lineSplitter(
      (l) => lines.push(l),
      () => {},
    );
    feed("a\nlast");
    feed.flush();
    expect(lines).toEqual(["a", "last"]);
  });

  it("drops an oversized line but keeps the following ones", () => {
    const lines: string[] = [];
    const warnings: string[] = [];
    const feed = lineSplitter(
      (l) => lines.push(l),
      (w) => warnings.push(w),
    );
    feed("x".repeat(MAX_LINE_BYTES + 1));
    feed("still the same huge line\nok\n");
    expect(lines).toEqual(["ok"]);
    expect(warnings).toHaveLength(1);
  });
});

describe("JsonRpcPeer", () => {
  const pair = (onRequest?: (m: string, p: unknown) => unknown) => {
    const out: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    const peer = new JsonRpcPeer({
      send: (l) => {
        out.push(JSON.parse(l));
        return true;
      },
      onRequest,
      onWarning: (w) => warnings.push(w),
    });
    return { peer, out, warnings };
  };

  it("matches responses to requests, including errors", async () => {
    const { peer, out } = pair();
    const a = peer.request("a");
    const b = peer.request("b");
    peer.receive(JSON.stringify({ id: out[1]?.id, error: { code: 7, message: "bad" } }));
    peer.receive(JSON.stringify({ id: out[0]?.id, result: 1 }));
    await expect(a).resolves.toBe(1);
    await expect(b).rejects.toMatchObject({ code: 7, message: "bad" });
    expect(peer.pendingCount).toBe(0);
  });

  it("times out requests that never get an answer", async () => {
    const { peer } = pair();
    await expect(peer.request("slow", {}, 30)).rejects.toThrow(/timed out/);
    expect(peer.pendingCount).toBe(0);
  });

  it("answers agent requests, and declines unknown ones instead of leaving them hanging", async () => {
    const withHandler = pair(async (m) => {
      if (m === "approve") return { ok: true };
      throw new RpcError(METHOD_NOT_FOUND, "nope");
    });
    withHandler.peer.receive(JSON.stringify({ id: 9, method: "approve" }));
    withHandler.peer.receive(JSON.stringify({ id: 10, method: "mystery" }));
    await waitFor(() => withHandler.out.length === 2);
    expect(withHandler.out).toEqual([
      { id: 9, result: { ok: true } },
      { id: 10, error: { code: METHOD_NOT_FOUND, message: "nope" } },
    ]);

    const without = pair();
    without.peer.receive(JSON.stringify({ id: 1, method: "approve" }));
    await waitFor(() => without.out.length === 1);
    expect(without.out[0]).toMatchObject({ id: 1, error: { code: METHOD_NOT_FOUND } });
  });

  it("ignores garbage and stray responses without throwing", () => {
    const { peer, warnings } = pair();
    peer.receive("not json");
    peer.receive("[1,2]");
    peer.receive(JSON.stringify({ id: 999, result: 1 }));
    peer.receive(JSON.stringify({ hello: "world" }));
    expect(warnings).toHaveLength(4);
  });

  it("rejects everything in flight when closed, and later requests too", async () => {
    const { peer } = pair();
    const p = peer.request("x");
    peer.close(new Error("gone"));
    await expect(p).rejects.toThrow("gone");
    await expect(peer.request("y")).rejects.toThrow("gone");
  });
});

describe("AgentProcess", () => {
  it("talks JSON-RPC to a real child process, surviving garbage output", async () => {
    const { peer, warnings, notes } = startAgent();
    await expect(peer.request("echo", { hi: 1 })).resolves.toEqual({ hi: 1 });
    await expect(peer.request("garbage")).resolves.toBe("after garbage");
    expect(warnings.some((w) => w.includes("not json"))).toBe(true);
    await expect(peer.request("notify")).resolves.toBe("done");
    expect(notes).toEqual([{ n: 1 }, { n: 2 }]);
    await expect(peer.request("fail")).rejects.toMatchObject({ code: 42 });
  });

  it("round-trips a request from the agent to us", async () => {
    const { peer } = startAgent([], (method, params) => ({ method, params, allowed: true }));
    await expect(peer.request("ask")).resolves.toEqual({
      method: "approve",
      params: { what: "rm -rf build" },
      allowed: true,
    });
  });

  it("reports a crash with stderr and fails pending requests", async () => {
    const { proc, peer } = startAgent();
    const pending = peer.request("hang");
    await expect(peer.request("crash")).rejects.toThrow(/exited \(3\)/);
    await expect(pending).rejects.toThrow(/exited/);
    expect((await proc.exited).code).toBe(3);
    expect(proc.stderrTail()).toContain("fatal: something broke");
    expect(proc.write("{}")).toBe(false);
  });

  it("kills an agent that ignores SIGTERM, plus the commands it started", async () => {
    const { proc, peer } = startAgent(["--ignore-sigterm"]);
    const { pid: childPid } = await peer.request<{ pid: number }>("spawnChild");
    expect(isAlive(childPid)).toBe(true);
    const started = Date.now();
    const exit = await proc.stop(300);
    expect(exit.signal).toBe("SIGKILL");
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(await waitFor(() => !isAlive(childPid))).toBe(true);
  });

  it("reports a missing binary instead of throwing", async () => {
    const proc = new AgentProcess({
      command: "/definitely/not/here",
      args: [],
      cwd: tmpdir(),
      onLine: () => {},
    });
    const exit = await proc.exited;
    expect(exit.code).toBe(-1);
    expect(proc.stderrTail()).toMatch(/ENOENT/);
    expect(proc.running).toBe(false);
  });

  it("tracks live processes and forgets them when they exit", async () => {
    const { proc } = startAgent();
    expect(AgentProcess.livePids()).toContain(proc.pid);
    await proc.stop(200);
    expect(AgentProcess.livePids()).not.toContain(proc.pid);
  });
});

describe("detection", () => {
  it("parses and compares versions", () => {
    expect(parseVersion("codex-cli 0.177.3")).toBe("0.177.3");
    expect(parseVersion("2026.01.28-fd13201")).toBe("2026.01.28");
    expect(parseVersion("no version")).toBeNull();
    expect(compareVersions("0.177.3", "0.177.0")).toBe(1);
    expect(compareVersions("2026.01.28", "2026.1.28")).toBe(0);
    expect(compareVersions("1.9.0", "1.19.0")).toBe(-1);
  });

  const fakeCli = (script: string) => {
    const dir = mkdtempSync(join(tmpdir(), "rig-bin-"));
    const file = join(dir, "fakecli");
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return dir;
  };

  it("finds binaries on PATH or in extra folders, ignoring non-executables", () => {
    const dir = fakeCli("echo hi");
    expect(findBinary(["fakecli"], dir, [])).toBe(join(dir, "fakecli"));
    expect(findBinary(["fakecli"], "", [dir])).toBe(join(dir, "fakecli"));
    chmodSync(join(dir, "fakecli"), 0o644);
    expect(findBinary(["fakecli"], dir, [])).toBeNull();
  });

  it("reports missing, too old, signed out, and ready CLIs", async () => {
    const savedPath = process.env.PATH;
    const run = async (script: string, signedIn?: boolean | null) => {
      process.env.PATH = fakeCli(script);
      try {
        return await cliDetector({
          names: ["fakecli"],
          minVersion: "1.5.0",
          install: "install it",
          upgrade: "upgrade it",
          signedIn: signedIn === undefined ? undefined : async () => signedIn,
          signInFix: "log in",
        })();
      } finally {
        process.env.PATH = savedPath;
      }
    };
    const missing = await cliDetector({
      names: ["surely-not-installed-xyz"],
      minVersion: "1.0.0",
      install: "install it",
      upgrade: "upgrade it",
    })();
    expect(missing).toMatchObject({ ok: false, installed: false, fix: "install it" });
    expect(await run("echo 'fakecli 1.2.0'")).toMatchObject({
      ok: false,
      version: "1.2.0",
      fix: "upgrade it",
    });
    expect(await run("echo garbage")).toMatchObject({ ok: false, installed: true, version: null });
    expect(await run("echo 'v1.6.0'", false)).toMatchObject({
      ok: false,
      signedIn: false,
      fix: "log in",
    });
    expect(await run("echo 'v1.6.0'", null)).toMatchObject({ ok: true, signedIn: null, fix: null });
    expect(await run("exit 1")).toMatchObject({ ok: false, installed: true });
  });
});

describe("ProviderRegistry", () => {
  it("lists every provider in a stable order and only marks adapters as supported", async () => {
    const registry = new ProviderRegistry({ claude: fakeProvider }, [
      {
        id: "codex",
        name: "Codex",
        capabilities: { approvals: "per-tool", resume: true },
        detect: async () => ({
          ok: true,
          installed: true,
          version: "1.0.0",
          signedIn: true,
          detail: null,
          fix: null,
        }),
      },
      {
        id: "gemini",
        name: "Gemini CLI",
        capabilities: { approvals: "per-tool", resume: true },
        detect: async () => {
          throw new Error("boom");
        },
      },
    ]);
    expect(registry.list()).toEqual([]);
    const [a, b] = await Promise.all([registry.refresh(), registry.refresh()]);
    expect(a).toBe(b);
    expect(a.map((p) => [p.id, p.supported, p.ready])).toEqual([
      ["claude", true, true],
      ["codex", false, false],
      ["gemini", false, false],
    ]);
    expect(registry.status("codex")?.detail).toMatch(/future Rig update/);
    expect(registry.status("gemini")?.detail).toMatch(/Detection failed: boom/);
  });
});
