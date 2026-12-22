import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerMessage, ThreadEvent } from "@rigcode/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { Orchestrator } from "../src/orchestrator.js";
import {
  type AcpSpec,
  acpApproval,
  agySpec,
  createAcpProvider,
  detectAgy,
  detectFx,
  detectGrok,
  detectKiro,
  detectMuse,
  detectPi,
  fxSpec,
  geminiSpec,
  grokSpec,
  kiroSpec,
  museSpec,
  newAcpTurnState,
  opencodeSpec,
  piSpec,
  toolCard,
  translateAcpUpdate,
} from "../src/providers/acp.js";
import { fakeProvider } from "../src/providers/fake.js";
import { ProviderRegistry, upcomingProviders } from "../src/providers/registry.js";
import { Store } from "../src/store.js";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((f) => f()));
  delete process.env.FAKE_ACP_UNAUTH;
  delete process.env.FAKE_ACP_LOAD_ONLY;
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean, ms = 8000) => {
  for (let t = 0; t < ms && !cond(); t += 10) await sleep(10);
  if (!cond()) throw new Error("timed out waiting");
};

function setup(spec: AcpSpec = opencodeSpec) {
  const logs: string[] = [];
  const acp = createAcpProvider(spec, {
    command: () => process.execPath,
    args: [FAKE_ACP],
    log: (m) => logs.push(m),
  });
  const dir = mkdtempSync(join(tmpdir(), "rig-acp-"));
  const store = new Store(join(dir, "t.db"));
  const sent: ServerMessage[] = [];
  const orch = new Orchestrator(
    store,
    new ProviderRegistry({ claude: fakeProvider, [spec.id]: acp }, []),
    (m) => sent.push(m),
  );
  cleanups.push(() => orch.shutdown());
  const thread = async (model?: string) => {
    const p = (await orch.handle({ type: "project.add", path: dir })) as { id: string };
    const t = (
      (await orch.handle({
        type: "thread.create",
        projectId: p.id,
        provider: spec.id,
        model: model ?? null,
      })) as { id: string }
    ).id;
    // New threads default to auto; approval scenarios need ask.
    await orch.handle({ type: "thread.setMode", threadId: t, mode: "ask" });
    return t;
  };
  const evs = (t: string) => store.eventsAfter(t, 0);
  const turn = async (t: string, text: string) => {
    const before = evs(t).length;
    await orch.handle({ type: "turn.send", threadId: t, text });
    await waitFor(() => !orch.isRunning(t));
    return evs(t).slice(before);
  };
  return { orch, store, sent, logs, thread, evs, turn, acp };
}
const last = (e: ThreadEvent[]) => e.at(-1) as Extract<ThreadEvent, { type: "turn.completed" }>;

describe("ACP adapter (fake agent)", () => {
  it("waits for tool input before showing the card, and asks with the agent's options", async () => {
    const c = setup();
    const t = await c.thread();
    void c.orch.handle({ type: "turn.send", threadId: t, text: "tool" });
    let req: Extract<ThreadEvent, { type: "approval.requested" }> | undefined;
    await waitFor(() => {
      req = c.evs(t).find((e) => e.type === "approval.requested") as typeof req;
      return !!req;
    });
    expect(req).toMatchObject({
      kind: "command",
      title: "ls -la",
      toolName: "Bash",
      input: { command: "ls -la" },
    });
    expect(req?.options?.map((o) => [o.id, o.kind])).toEqual([
      ["once", "allow"],
      ["always", "allow"],
      ["reject", "deny"],
    ]);
    const calls = c.evs(t).filter((e) => e.type === "tool.call");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: "Bash", input: { command: "ls -la" } });
    await c.orch.handle({
      type: "approval.respond",
      threadId: t,
      approvalId: req?.approvalId ?? "",
      decision: "allow",
      optionId: "always",
    });
    await waitFor(() => !c.orch.isRunning(t));
    expect(c.evs(t).find((e) => e.type === "tool.result")).toMatchObject({
      isError: false,
      content: "a.txt\nb.txt",
    });
    expect(c.evs(t).find((e) => e.type === "assistant.text")).toMatchObject({
      text: "option=always",
    });
  });

  it("turns thoughts into reasoning, plans into plan updates, and text into one message", async () => {
    const c = setup();
    const t = await c.thread();
    const evs = await c.turn(t, "think plan");
    const types = evs.map((e) => e.type);
    expect(types).toEqual([
      "user.message",
      "turn.started",
      "session.init",
      "reasoning.text",
      "plan.updated",
      "assistant.text",
      "turn.completed",
    ]);
    expect(evs[3]).toMatchObject({ text: "Let me think." });
    expect(evs[4]).toMatchObject({
      steps: [
        { text: "Read", status: "completed" },
        { text: "Edit", status: "pending" },
      ],
    });
    expect(evs[5]).toMatchObject({ text: "ACP says: think plan" });
  });

  it("maps stop reasons and agent errors", async () => {
    const c = setup();
    const t = await c.thread();
    expect(last(await c.turn(t, "maxtok"))).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/output limit/),
    });
    expect(last(await c.turn(t, "fail"))).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/provider exploded/),
    });
    expect(last(await c.turn(t, "unauthorized"))).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/opencode auth login/),
    });
  });

  it("logs unknown update kinds once and keeps going", async () => {
    const c = setup();
    const t = await c.thread();
    expect(last(await c.turn(t, "unknown"))).toMatchObject({ outcome: "success" });
    expect(c.logs.filter((l) => l.includes("hologram_update"))).toHaveLength(1);
  });

  it("answers for the user with a one-time allow, not the agent's 'always'", async () => {
    const c = setup();
    const t = await c.thread();
    await c.orch.handle({ type: "thread.setMode", threadId: t, mode: "full" });
    const evs = await c.turn(t, "tool alwaysfirst");
    expect(evs.find((e) => e.type === "approval.requested")).toBeUndefined();
    expect(evs.find((e) => e.type === "assistant.text")).toMatchObject({ text: "option=once" });
  });

  it("sets the thread's model through the session config", async () => {
    const c = setup();
    const t = await c.thread("m/two");
    const evs = await c.turn(t, "hi");
    expect(evs.find((e) => e.type === "session.init")).toMatchObject({ model: "m/two" });
    expect(evs.some((e) => e.type === "notice")).toBe(false);
  });

  it("reports a model the agent rejects, and carries on with its default", async () => {
    const c = setup();
    const t = await c.thread("m/nope");
    const evs = await c.turn(t, "hi");
    expect(evs.find((e) => e.type === "notice")).toMatchObject({
      text: expect.stringMatching(/Couldn't switch to model "m\/nope"/),
    });
    expect(last(evs)).toMatchObject({ outcome: "success" });
  });

  it("recovers from a crash: error with stderr, then a new session with a notice", async () => {
    const c = setup();
    const t = await c.thread();
    await c.turn(t, "first");
    const crashed = await c.turn(t, "crash");
    expect(last(crashed)).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/stopped unexpectedly \(exit code 7\)[\s\S]*fake acp crash/),
    });
    const next = await c.turn(t, "again");
    expect(next.find((e) => e.type === "notice")).toMatchObject({
      text: expect.stringMatching(/couldn't be reopened/),
    });
    expect(next.map((e) => e.type)).toContain("session.init");
    expect(last(next)).toMatchObject({ outcome: "success" });
  });

  it("reopens sessions with session/load without showing the replayed history", async () => {
    process.env.FAKE_ACP_LOAD_ONLY = "1";
    const c = setup();
    const t = await c.thread();
    await c.turn(t, "one");
    // Restart the agent process, as after quitting Rig.
    await c.acp.shutdown?.();
    // A fresh process doesn't know the session, so load fails: notice + new session.
    const evs = await c.turn(t, "two");
    expect(evs.some((e) => e.type === "assistant.text" && e.text.includes("REPLAY"))).toBe(false);
    expect(c.sent.some((m) => m.type === "delta" && m.text.includes("REPLAY"))).toBe(false);
    expect(last(evs)).toMatchObject({ outcome: "success" });
  });

  it("ends a turn whose agent ignores cancel", async () => {
    const c = setup();
    const t = await c.thread();
    void c.orch.handle({ type: "turn.send", threadId: t, text: "stubborn" });
    await waitFor(() => c.evs(t).some((e) => e.type === "session.init"));
    await sleep(20);
    const started = Date.now();
    await c.orch.handle({ type: "turn.interrupt", threadId: t });
    await waitFor(() => !c.orch.isRunning(t));
    expect(Date.now() - started).toBeLessThan(7000);
    expect(last(c.evs(t))).toMatchObject({ outcome: "interrupted" });
  }, 15_000);

  it("explains a signed-out Gemini CLI", async () => {
    process.env.FAKE_ACP_UNAUTH = "1";
    const c = setup(geminiSpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hi");
    expect(last(evs)).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/Gemini CLI is not signed in.*GEMINI_API_KEY/s),
    });
  });

  it("drives Pi through the same fake ACP agent as OpenCode/Gemini", async () => {
    const c = setup(piSpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hello");
    expect(last(evs)).toMatchObject({ outcome: "success" });
    expect(evs.some((e) => e.type === "assistant.text")).toBe(true);
  });

  it("explains a signed-out Pi session", async () => {
    process.env.FAKE_ACP_UNAUTH = "1";
    const c = setup(piSpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hi");
    expect(last(evs)).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/Pi is not signed in.*\/login/s),
    });
  });

  it("drives Kiro through the same fake ACP agent as OpenCode/Gemini", async () => {
    const c = setup(kiroSpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hello");
    expect(last(evs)).toMatchObject({ outcome: "success" });
    expect(evs.some((e) => e.type === "assistant.text")).toBe(true);
  });

  it("explains a signed-out Kiro session", async () => {
    process.env.FAKE_ACP_UNAUTH = "1";
    const c = setup(kiroSpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hi");
    expect(last(evs)).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/Kiro is not signed in.*kiro-cli login/s),
    });
  });

  it("drives fx through the same fake ACP agent as OpenCode/Gemini", async () => {
    const c = setup(fxSpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hello");
    expect(last(evs)).toMatchObject({ outcome: "success" });
    expect(evs.some((e) => e.type === "assistant.text")).toBe(true);
  });

  it("explains a signed-out fx session", async () => {
    process.env.FAKE_ACP_UNAUTH = "1";
    const c = setup(fxSpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hi");
    expect(last(evs)).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/fx is not signed in.*fx login/s),
    });
  });
});

describe("Pi registry agent", () => {
  it("exposes piSpec for the pi-acp bridge", () => {
    expect(piSpec).toMatchObject({
      id: "pi",
      name: "Pi",
      binaries: ["pi-acp"],
      args: [],
      minVersion: "0.0.36",
      install: expect.stringMatching(/pi-coding-agent.*pi-acp/),
      signInFix: "pi",
    });
    const provider = createAcpProvider(piSpec);
    expect(provider.id).toBe("pi");
    expect(provider.name).toBe("Pi");
    expect(provider.capabilities).toEqual({ approvals: "per-tool", resume: true });
  });

  it("lists Pi in upcomingProviders and ORDER via registry refresh", async () => {
    expect(upcomingProviders.some((p) => p.id === "pi")).toBe(true);
    const pi = createAcpProvider(piSpec, {
      command: () => process.execPath,
      args: [FAKE_ACP],
      log: () => {},
    });
    const registry = new ProviderRegistry({ claude: fakeProvider, pi }, []);
    const list = await registry.refresh();
    expect(list.map((p) => p.id)).toEqual(["claude", "pi"]);
    expect(registry.status("pi")).toMatchObject({
      id: "pi",
      name: "Pi",
      supported: true,
      ready: true,
    });
  });

  it("detectPi returns a structured Detection (install hint when missing)", async () => {
    const d = await detectPi();
    expect(d).toEqual(
      expect.objectContaining({
        installed: expect.any(Boolean),
        ok: expect.any(Boolean),
      }),
    );
    if (!d.installed) {
      expect(d.fix).toMatch(/pi-coding-agent.*pi-acp/);
      expect(d.ok).toBe(false);
    }
  });
});

describe("Kiro registry agent", () => {
  it("exposes kiroSpec for native kiro-cli acp", () => {
    expect(kiroSpec).toMatchObject({
      id: "kiro",
      name: "Kiro",
      binaries: ["kiro-cli"],
      args: ["acp"],
      minVersion: "2.28.0",
      install: expect.stringMatching(/cli\.kiro\.dev\/install/),
      signInFix: "kiro-cli login",
    });
    const provider = createAcpProvider(kiroSpec);
    expect(provider.id).toBe("kiro");
    expect(provider.name).toBe("Kiro");
    expect(provider.capabilities).toEqual({ approvals: "per-tool", resume: true });
  });

  it("lists Kiro in upcomingProviders and ORDER via registry refresh", async () => {
    expect(upcomingProviders.some((p) => p.id === "kiro")).toBe(true);
    const kiro = createAcpProvider(kiroSpec, {
      command: () => process.execPath,
      args: [FAKE_ACP],
      log: () => {},
    });
    const registry = new ProviderRegistry({ claude: fakeProvider, kiro }, []);
    const list = await registry.refresh();
    expect(list.map((p) => p.id)).toEqual(["claude", "kiro"]);
    expect(registry.status("kiro")).toMatchObject({
      id: "kiro",
      name: "Kiro",
      supported: true,
      ready: true,
    });
  });

  it("detectKiro returns a structured Detection (install hint when missing)", async () => {
    const d = await detectKiro();
    expect(d).toEqual(
      expect.objectContaining({
        installed: expect.any(Boolean),
        ok: expect.any(Boolean),
      }),
    );
    if (!d.installed) {
      expect(d.fix).toMatch(/cli\.kiro\.dev\/install/);
      expect(d.ok).toBe(false);
    }
  });
});

describe("fx registry agent", () => {
  it("exposes fxSpec for native fx acp", () => {
    expect(fxSpec).toMatchObject({
      id: "fx",
      name: "fx",
      binaries: ["fx"],
      args: ["acp"],
      minVersion: "0.0.6",
      install: expect.stringMatching(/fx\.sh\/setup\.sh/),
      signInFix: "fx login",
    });
    const provider = createAcpProvider(fxSpec);
    expect(provider.id).toBe("fx");
    expect(provider.name).toBe("fx");
    expect(provider.capabilities).toEqual({ approvals: "per-tool", resume: true });
  });

  it("lists fx in upcomingProviders and ORDER via registry refresh", async () => {
    expect(upcomingProviders.some((p) => p.id === "fx")).toBe(true);
    const fx = createAcpProvider(fxSpec, {
      command: () => process.execPath,
      args: [FAKE_ACP],
      log: () => {},
    });
    const registry = new ProviderRegistry({ claude: fakeProvider, fx }, []);
    const list = await registry.refresh();
    expect(list.map((p) => p.id)).toEqual(["claude", "fx"]);
    expect(registry.status("fx")).toMatchObject({
      id: "fx",
      name: "fx",
      supported: true,
      ready: true,
    });
  });

  it("detectFx returns a structured Detection (install hint when missing)", async () => {
    const d = await detectFx();
    expect(d).toEqual(
      expect.objectContaining({
        installed: expect.any(Boolean),
        ok: expect.any(Boolean),
      }),
    );
    if (!d.installed) {
      expect(d.fix).toMatch(/fx\.sh\/setup\.sh/);
      expect(d.ok).toBe(false);
    }
  });
});

describe("Grok registry agent", () => {
  it("exposes grokSpec for native grok agent stdio", () => {
    expect(grokSpec).toMatchObject({
      id: "grok",
      name: "Grok",
      binaries: ["grok"],
      args: ["agent", "stdio"],
      minVersion: "1.0.0",
      install: expect.stringMatching(/x\.ai\/cli\/install/),
      signInFix: "grok login",
    });
    const provider = createAcpProvider(grokSpec);
    expect(provider.id).toBe("grok");
    expect(provider.name).toBe("Grok");
    expect(provider.capabilities).toEqual({ approvals: "per-tool", resume: true });
  });

  it("lists Grok in upcomingProviders and ORDER via registry refresh", async () => {
    expect(upcomingProviders.some((p) => p.id === "grok")).toBe(true);
    const grok = createAcpProvider(grokSpec, {
      command: () => process.execPath,
      args: [FAKE_ACP],
      log: () => {},
    });
    const registry = new ProviderRegistry({ claude: fakeProvider, grok }, []);
    const list = await registry.refresh();
    expect(list.map((p) => p.id)).toEqual(["claude", "grok"]);
    expect(registry.status("grok")).toMatchObject({
      id: "grok",
      name: "Grok",
      supported: true,
      ready: true,
    });
  });

  it("drives grok through the same fake ACP agent as OpenCode/Gemini", async () => {
    const c = setup(grokSpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hello");
    expect(last(evs)).toMatchObject({ outcome: "success" });
    expect(evs.some((e) => e.type === "assistant.text")).toBe(true);
  });

  it("explains a signed-out grok session", async () => {
    process.env.FAKE_ACP_UNAUTH = "1";
    const c = setup(grokSpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hi");
    expect(last(evs)).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/Grok is not signed in.*grok login/s),
    });
  });

  it("detectGrok returns a structured Detection (install hint when missing)", async () => {
    const d = await detectGrok();
    expect(d).toEqual(
      expect.objectContaining({
        installed: expect.any(Boolean),
        ok: expect.any(Boolean),
      }),
    );
    if (!d.installed) {
      expect(d.fix).toMatch(/x\.ai\/cli\/install/);
      expect(d.ok).toBe(false);
    }
  });
});

describe("Muse registry agent", () => {
  it("exposes museSpec for the muse-acp bridge", () => {
    expect(museSpec).toMatchObject({
      id: "muse",
      name: "Muse",
      binaries: ["muse-acp"],
      args: [],
      minVersion: "0.29.0",
      install: expect.stringMatching(/dev\.meta\.ai\/install.*@brokkai\/muse-acp/),
      signInFix: "muse",
    });
    const provider = createAcpProvider(museSpec);
    expect(provider.id).toBe("muse");
    expect(provider.name).toBe("Muse");
    expect(provider.capabilities).toEqual({ approvals: "per-tool", resume: true });
  });

  it("lists Muse in upcomingProviders and ORDER via registry refresh", async () => {
    expect(upcomingProviders.some((p) => p.id === "muse")).toBe(true);
    const muse = createAcpProvider(museSpec, {
      command: () => process.execPath,
      args: [FAKE_ACP],
      log: () => {},
    });
    const registry = new ProviderRegistry({ claude: fakeProvider, muse }, []);
    const list = await registry.refresh();
    expect(list.map((p) => p.id)).toEqual(["claude", "muse"]);
    expect(registry.status("muse")).toMatchObject({
      id: "muse",
      name: "Muse",
      supported: true,
      ready: true,
    });
  });

  it("drives muse through the same fake ACP agent as OpenCode/Gemini", async () => {
    const c = setup(museSpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hello");
    expect(last(evs)).toMatchObject({ outcome: "success" });
    expect(evs.some((e) => e.type === "assistant.text")).toBe(true);
  });

  it("detectMuse returns a structured Detection (install hint when missing)", async () => {
    const d = await detectMuse();
    expect(d).toEqual(
      expect.objectContaining({
        installed: expect.any(Boolean),
        ok: expect.any(Boolean),
      }),
    );
    if (!d.installed) {
      expect(d.fix).toMatch(/dev\.meta\.ai\/install|@brokkai\/muse-acp/);
      expect(d.ok).toBe(false);
    }
  });
});

describe("Antigravity (agy) registry agent", () => {
  it("exposes agySpec for native agy acp", () => {
    expect(agySpec).toMatchObject({
      id: "agy",
      name: "Antigravity",
      binaries: ["agy"],
      args: ["acp"],
      minVersion: "1.5.10",
      install: expect.stringMatching(/antigravity\.google\/cli\/install/),
      signInFix: "agy",
    });
    const provider = createAcpProvider(agySpec);
    expect(provider.id).toBe("agy");
    expect(provider.name).toBe("Antigravity");
    expect(provider.capabilities).toEqual({ approvals: "per-tool", resume: true });
  });

  it("lists Antigravity in upcomingProviders and ORDER via registry refresh", async () => {
    expect(upcomingProviders.some((p) => p.id === "agy")).toBe(true);
    const agy = createAcpProvider(agySpec, {
      command: () => process.execPath,
      args: [FAKE_ACP],
      log: () => {},
    });
    const registry = new ProviderRegistry({ claude: fakeProvider, agy }, []);
    const list = await registry.refresh();
    expect(list.map((p) => p.id)).toEqual(["claude", "agy"]);
    expect(registry.status("agy")).toMatchObject({
      id: "agy",
      name: "Antigravity",
      supported: true,
      ready: true,
    });
  });

  it("drives agy through the same fake ACP agent as OpenCode/Gemini", async () => {
    const c = setup(agySpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hello");
    expect(last(evs)).toMatchObject({ outcome: "success" });
    expect(evs.some((e) => e.type === "assistant.text")).toBe(true);
  });

  it("explains a signed-out agy session", async () => {
    process.env.FAKE_ACP_UNAUTH = "1";
    const c = setup(agySpec);
    const t = await c.thread();
    const evs = await c.turn(t, "hi");
    expect(last(evs)).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/Antigravity is not signed in.*agy/s),
    });
  });

  it("detectAgy returns a structured Detection (install hint when missing)", async () => {
    const d = await detectAgy();
    expect(d).toEqual(
      expect.objectContaining({
        installed: expect.any(Boolean),
        ok: expect.any(Boolean),
      }),
    );
    if (!d.installed) {
      expect(d.fix).toMatch(/antigravity\.google\/cli\/install/);
      expect(d.ok).toBe(false);
    }
  });
});

describe("ACP translation", () => {
  it("maps tool kinds to Rig cards", () => {
    const base = { title: "t", rawInput: {}, content: [], locations: [] };
    expect(toolCard({ ...base, kind: "execute", rawInput: { command: "npm test" } })).toMatchObject(
      { name: "Bash", input: { command: "npm test" } },
    );
    expect(
      toolCard({
        ...base,
        kind: "edit",
        content: [{ type: "diff", path: "/a.ts", oldText: "x", newText: "y" }],
      }),
    ).toEqual({
      name: "Edit",
      input: { file_path: "/a.ts", old_string: "x", new_string: "y" },
    });
    expect(
      toolCard({
        ...base,
        kind: "edit",
        content: [{ type: "diff", path: "/n.ts", oldText: null, newText: "new" }],
      }),
    ).toEqual({
      name: "Write",
      input: { file_path: "/n.ts", content: "new" },
    });
    expect(
      toolCard({ ...base, kind: "edit", rawInput: { filePath: "/w.txt", content: "hello" } }),
    ).toEqual({
      name: "Write",
      input: { file_path: "/w.txt", content: "hello" },
    });
    expect(toolCard({ ...base, kind: "read", locations: [{ path: "/r.ts" }] })).toEqual({
      name: "Read",
      input: { file_path: "/r.ts" },
    });
    expect(toolCard({ ...base, kind: "other", title: "mcp_thing", rawInput: { a: 1 } })).toEqual({
      name: "mcp_thing",
      input: { a: 1 },
    });
  });

  it("titles file approvals with a project-relative path", () => {
    const params = {
      toolCall: { toolCallId: "x", title: "/proj/src/a.ts", kind: "edit" },
      options: [{ optionId: "once", kind: "allow_once", name: "Allow once" }],
    };
    expect(acpApproval(params, newAcpTurnState(), "/proj").request.title).toBe("Edit src/a.ts");
    expect(
      acpApproval(
        { ...params, toolCall: { ...params.toolCall, kind: "execute", title: "npm test" } },
        newAcpTurnState(),
        "/proj",
      ).request.title,
    ).toBe("npm test");
  });

  it("survives junk updates", () => {
    const s = newAcpTurnState();
    expect(translateAcpUpdate(null, s)).toEqual([]);
    expect(translateAcpUpdate({ sessionUpdate: "tool_call" }, s)).toEqual([]);
    expect(
      translateAcpUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "image" } }, s),
    ).toEqual([]);
  });

  it("merges OpenCode permissions into the user's inline config", () => {
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      model: "x/y",
      permission: { read: "deny", bash: "allow" },
    });
    try {
      const cfg = JSON.parse(opencodeSpec.env?.().OPENCODE_CONFIG_CONTENT ?? "{}");
      // A provider block for Ollama is added too when it's installed on this computer.
      expect({ model: cfg.model, permission: cfg.permission }).toEqual({
        model: "x/y",
        permission: { read: "deny", bash: "ask", edit: "ask", webfetch: "ask" },
      });
    } finally {
      delete process.env.OPENCODE_CONFIG_CONTENT;
    }
  });
});
