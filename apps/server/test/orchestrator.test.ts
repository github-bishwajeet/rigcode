import { chmodSync, mkdirSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ServerMessage, Thread, ThreadEvent } from "@rigcode/contracts";
import { describe, expect, it } from "vitest";
import { isAllowedOrigin } from "../src/http.js";
import { Orchestrator, type OrchestratorOptions } from "../src/orchestrator.js";
import { fakeProvider } from "../src/providers/fake.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { Store } from "../src/store.js";

/** Claude and Codex both run the fake adapter; nothing else is supported. */
const registry = () =>
  new ProviderRegistry({ claude: fakeProvider, codex: { ...fakeProvider, name: "Codex" } }, []);

function setup(opts: OrchestratorOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rig-test-"));
  const store = new Store(join(dir, "t.db"));
  const sent: ServerMessage[] = [];
  const orch = new Orchestrator(store, registry(), (m) => sent.push(m), opts);
  return { dir, store, sent, orch };
}

const waitIdle = async (orch: Orchestrator, id: string) => {
  for (let i = 0; i < 200 && orch.isRunning(id); i++) await new Promise((r) => setTimeout(r, 5));
};
const types = (events: ThreadEvent[]) => events.map((e) => e.type);

async function newThread(o: ReturnType<typeof setup>, extra: Record<string, unknown> = {}) {
  const project = (await o.orch.handle({ type: "project.add", path: o.dir })) as { id: string };
  return (await o.orch.handle({
    type: "thread.create",
    projectId: project.id,
    ...extra,
  })) as Thread;
}

/** New threads default to auto-approve; ask first when the test needs a pending approval. */
async function askThread(o: ReturnType<typeof setup>, extra: Record<string, unknown> = {}) {
  const t = await newThread(o, extra);
  await o.orch.handle({ type: "thread.setMode", threadId: t.id, mode: "ask" });
  return t;
}

const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
};
const pendingApproval = async (o: ReturnType<typeof setup>, threadId: string) => {
  let req: ThreadEvent | undefined;
  await waitFor(() => {
    req = o.store.eventsAfter(threadId, 0).find((e) => e.type === "approval.requested");
    return !!req;
  });
  return req as Extract<ThreadEvent, { type: "approval.requested" }>;
};

describe("orchestrator", () => {
  it("runs a turn and persists ordered events", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "hello" });
    await waitIdle(o.orch, t.id);
    const events = o.store.eventsAfter(t.id, 0);
    expect(types(events)).toEqual([
      "user.message",
      "turn.started",
      "session.init",
      "assistant.text",
      "turn.completed",
    ]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(o.store.getThread(t.id)).toMatchObject({
      status: "idle",
      title: "hello",
      sessionId: "fake-session",
    });
    expect(o.sent.some((m) => m.type === "delta")).toBe(true);
  });

  it("runs a message the phone sends twice only once", async () => {
    const o = setup();
    const t = await newThread(o);
    const send = { type: "turn.send", threadId: t.id, text: "hello", clientId: "m1" } as const;
    await o.orch.handle(send);
    await waitIdle(o.orch, t.id);
    await o.orch.handle(send); // the reply was lost, so the phone sent it again
    await o.orch.handle({ ...send, clientId: "m2", text: "again" });
    await waitIdle(o.orch, t.id);
    const said = o.store.eventsAfter(t.id, 0).filter((e) => e.type === "user.message");
    expect(said.map((e) => (e.type === "user.message" ? e.text : ""))).toEqual(["hello", "again"]);
    expect(await o.orch.handle({ type: "ping" })).toBeNull();
  });

  it("replays only events after a given seq", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "hi" });
    await waitIdle(o.orch, t.id);
    const replay = (await o.orch.handle({
      type: "thread.history",
      threadId: t.id,
      afterSeq: 3,
    })) as ThreadEvent[];
    expect(replay.map((e) => e.seq)).toEqual([4, 5]);
  });

  it("waits for approval and records the decision", async () => {
    const o = setup();
    const t = await askThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "use a tool" });
    await new Promise((r) => setTimeout(r, 10));
    const req = o.store.eventsAfter(t.id, 0).find((e) => e.type === "approval.requested");
    expect(req).toBeDefined();
    await o.orch.handle({
      type: "approval.respond",
      threadId: t.id,
      approvalId: (req as { approvalId: string }).approvalId,
      decision: "allow",
    });
    await waitIdle(o.orch, t.id);
    const ev = types(o.store.eventsAfter(t.id, 0));
    expect(ev).toContain("approval.resolved");
    expect(ev).toContain("tool.result");
    expect(ev.at(-1)).toBe("turn.completed");
  });

  it("auto mode skips approvals", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "thread.setMode", threadId: t.id, mode: "auto" });
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "use a tool" });
    await waitIdle(o.orch, t.id);
    expect(types(o.store.eventsAfter(t.id, 0))).not.toContain("approval.requested");
  });

  it("full mode skips approvals like auto", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "thread.setMode", threadId: t.id, mode: "full" });
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "use a tool" });
    await waitIdle(o.orch, t.id);
    expect(types(o.store.eventsAfter(t.id, 0))).not.toContain("approval.requested");
  });

  it("auto_edits auto-approves file tools but asks for commands", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "thread.setMode", threadId: t.id, mode: "auto_edits" });
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "use a tool" });
    await waitIdle(o.orch, t.id);
    expect(types(o.store.eventsAfter(t.id, 0))).not.toContain("approval.requested");

    const t2 = await newThread(o);
    await o.orch.handle({ type: "thread.setMode", threadId: t2.id, mode: "auto_edits" });
    await o.orch.handle({ type: "turn.send", threadId: t2.id, text: "run cmd" });
    await waitIdle(o.orch, t2.id);
    expect(types(o.store.eventsAfter(t2.id, 0))).toContain("approval.requested");
  });

  it("interrupts a running turn", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "slow" });
    await expect(
      o.orch.handle({ type: "turn.send", threadId: t.id, text: "again" }),
    ).rejects.toThrow(/already running/);
    await o.orch.handle({ type: "turn.interrupt", threadId: t.id });
    await waitIdle(o.orch, t.id);
    const last = o.store.eventsAfter(t.id, 0).at(-1);
    expect(last).toMatchObject({ type: "turn.completed", outcome: "interrupted" });
  });

  it("reports provider errors as a completed turn", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "fail" });
    await waitIdle(o.orch, t.id);
    expect(o.store.eventsAfter(t.id, 0).at(-1)).toMatchObject({
      outcome: "error",
      message: "fake failure",
    });
    expect(o.store.getThread(t.id)?.status).toBe("idle");
  });

  it("recovers threads left running by a crash", async () => {
    const o = setup();
    const t = await newThread(o);
    o.store.updateThread(t.id, { status: "running" });
    o.orch.recover();
    expect(o.store.getThread(t.id)?.status).toBe("idle");
    expect(o.store.eventsAfter(t.id, 0).at(-1)).toMatchObject({ outcome: "interrupted" });
  });

  it("rejects missing folders and dedupes projects", async () => {
    const o = setup();
    await expect(
      o.orch.handle({ type: "project.add", path: "/definitely/not/here" }),
    ).rejects.toThrow(/not found/);
    // Relative names resolve from $HOME, not the server cwd.
    await expect(o.orch.handle({ type: "project.add", path: "cursor" })).rejects.toThrow(
      /full path/,
    );
    const a = await o.orch.handle({ type: "project.add", path: o.dir });
    const b = await o.orch.handle({ type: "project.add", path: `${o.dir}/` });
    expect(a).toEqual(b);
  });

  it("renames a project", async () => {
    const o = setup();
    const project = (await o.orch.handle({ type: "project.add", path: o.dir })) as {
      id: string;
      name: string;
    };
    const renamed = (await o.orch.handle({
      type: "project.rename",
      projectId: project.id,
      name: "  New Name  ",
    })) as { id: string; name: string };
    expect(renamed).toMatchObject({ id: project.id, name: "New Name" });
    expect(o.store.getProject(project.id)?.name).toBe("New Name");
  });

  it("creates a missing folder when create is set", async () => {
    const o = setup();
    const path = join(o.dir, "brand-new");
    const project = (await o.orch.handle({
      type: "project.add",
      path,
      create: true,
    })) as { id: string; path: string };
    expect(project.path).toBe(realpathSync(path));
    expect(statSync(path).isDirectory()).toBe(true);
  });

  it("accumulates token and cost usage on the thread", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "hi" });
    await waitIdle(o.orch, t.id);
    const after = o.store.getThread(t.id)!;
    expect(after.tokens).toBeGreaterThan(0);
    expect(after.costUsd).toBeGreaterThan(0);
  });

  it.skipIf(process.getuid?.() === 0)(
    "flags folders it can't read, so the UI can guide the user",
    async () => {
      const o = setup();
      const locked = join(o.dir, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      try {
        await expect(o.orch.handle({ type: "project.add", path: locked })).rejects.toMatchObject({
          code: "folder-access",
        });
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  it("reports whether Git works", async () => {
    const o = setup();
    const [git] = (await o.orch.handle({ type: "system.check" })) as {
      id: string;
      ok: boolean;
    }[];
    expect(git).toMatchObject({ id: "git", ok: true });
  });
});

describe("replies the agent starts by itself", () => {
  it("shows them as a turn in the thread they belong to", async () => {
    let wake: (sessionId: string) => void = () => {};
    const adapter = {
      ...fakeProvider,
      onFollowUp: (l: (sessionId: string) => void) => {
        wake = l;
      },
      async *runTurn(input: Parameters<typeof fakeProvider.runTurn>[0]) {
        if (input.followUp) {
          yield {
            kind: "event" as const,
            body: { type: "assistant.text" as const, text: "Both reviews are back." },
          };
        } else yield* fakeProvider.runTurn(input);
        yield {
          kind: "event" as const,
          body: { type: "turn.completed" as const, outcome: "success" as const },
        };
      },
    };
    const dir = mkdtempSync(join(tmpdir(), "rig-follow-"));
    const store = new Store(join(dir, "t.db"));
    const orch = new Orchestrator(store, new ProviderRegistry({ claude: adapter }, []), () => {});
    const o = { dir, store, orch, sent: [] as ServerMessage[] };
    const t = await newThread(o as unknown as ReturnType<typeof setup>);
    await orch.handle({ type: "turn.send", threadId: t.id, text: "review it" });
    await waitIdle(orch, t.id);
    const sessionId = store.getThread(t.id)?.sessionId;
    expect(sessionId).toBeTruthy();
    wake(sessionId as string);
    expect(orch.isRunning(t.id)).toBe(true);
    await waitIdle(orch, t.id);
    const events = store.eventsAfter(t.id, 0);
    const last = events.slice(events.findLastIndex((e) => e.type === "turn.started"));
    expect(types(last)).toEqual(["turn.started", "assistant.text", "turn.completed"]);
    // Nothing for a session no thread has.
    wake("someone-else");
    expect(orch.isRunning(t.id)).toBe(false);
  });
});

describe("background work", () => {
  it("shows on the thread until it finishes", async () => {
    let report: (sessionId: string, tasks: number) => void = () => {};
    const adapter = {
      ...fakeProvider,
      onBackground: (l: (sessionId: string, tasks: number) => void) => {
        report = l;
      },
    };
    const dir = mkdtempSync(join(tmpdir(), "rig-bg-"));
    const store = new Store(join(dir, "t.db"));
    const sent: ServerMessage[] = [];
    const orch = new Orchestrator(store, new ProviderRegistry({ claude: adapter }, []), (m) =>
      sent.push(m),
    );
    const t = await newThread({ dir, store, orch, sent } as unknown as ReturnType<typeof setup>);
    await orch.handle({ type: "turn.send", threadId: t.id, text: "render it" });
    await waitIdle(orch, t.id);
    const sessionId = store.getThread(t.id)?.sessionId as string;
    report(sessionId, 1);
    expect(store.getThread(t.id)?.background).toBe(1);
    expect(store.listThreads().find((x) => x.id === t.id)?.background).toBe(1);
    const pushed = sent.at(-1);
    expect(pushed?.type === "thread.upserted" && pushed.thread.background).toBe(1);
    report(sessionId, 0);
    expect(store.getThread(t.id)?.background).toBeUndefined();
    report("someone-else", 2);
    expect(store.listThreads().some((x) => x.background)).toBe(false);
  });
});

describe("origin check", () => {
  it("allows local pages only", () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
    // Vite's port is Rig's page only under `bun dev` (RIG_DEV=1).
    const dev = process.env.RIG_DEV;
    delete process.env.RIG_DEV;
    expect(isAllowedOrigin("http://localhost:5173", 4580)).toBe(false);
    process.env.RIG_DEV = "1";
    expect(isAllowedOrigin("http://localhost:5173", 4580)).toBe(true);
    if (dev === undefined) delete process.env.RIG_DEV;
    else process.env.RIG_DEV = dev;
    expect(isAllowedOrigin("http://127.0.0.1:4580", 4580)).toBe(true);
    expect(isAllowedOrigin("https://evil.example", 4580)).toBe(false);
    // Another local port (say, an untrusted repo's dev server) isn't Rig's page.
    expect(isAllowedOrigin("http://localhost:3000", 4580)).toBe(false);
    expect(isAllowedOrigin("null", 4580)).toBe(false);
  });
});

describe("turn completion ordering", () => {
  it("thread is idle by the time turn.completed is broadcast", async () => {
    const o = setup();
    const t = await newThread(o);
    let runningAtCompletion: boolean | undefined;
    const orch = new Orchestrator(o.store, registry(), (m) => {
      if (m.type === "event" && m.event.type === "turn.completed")
        runningAtCompletion = orch.isRunning(t.id);
    });
    await orch.handle({ type: "turn.send", threadId: t.id, text: "hi" });
    await waitIdle(orch, t.id);
    expect(runningAtCompletion).toBe(false);
  });
});

describe("providers", () => {
  it("creates threads for a supported provider with a model, defaulting to Claude", async () => {
    const o = setup();
    const def = await newThread(o);
    expect(def).toMatchObject({ provider: "claude", model: null });
    const t = await newThread(o, { provider: "codex", model: "gpt-x" });
    expect(t).toMatchObject({ provider: "codex", model: "gpt-x" });
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "hi" });
    await waitIdle(o.orch, t.id);
    expect(o.store.eventsAfter(t.id, 0).find((e) => e.type === "session.init")).toMatchObject({
      model: "gpt-x",
    });
  });

  it("switches the agent only before the first message, and resets the model", async () => {
    const o = setup();
    const t = await newThread(o, { model: "fake-large" });
    const switched = await o.orch.handle({
      type: "thread.setProvider",
      threadId: t.id,
      provider: "codex",
    });
    expect(switched).toMatchObject({ provider: "codex", model: null });
    await expect(
      o.orch.handle({ type: "thread.setProvider", threadId: t.id, provider: "gemini" }),
    ).rejects.toThrow(/isn't supported/);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "hi" });
    await waitIdle(o.orch, t.id);
    await expect(
      o.orch.handle({ type: "thread.setProvider", threadId: t.id, provider: "claude" }),
    ).rejects.toThrow(/after the conversation started/);
    // Same provider is a no-op, even after messages.
    await expect(
      o.orch.handle({ type: "thread.setProvider", threadId: t.id, provider: "codex" }),
    ).resolves.toMatchObject({ provider: "codex" });
  });

  it("includes suggested models in provider status", async () => {
    const o = setup();
    const list = (await o.orch.handle({ type: "providers.list" })) as {
      models: { id: string }[];
    }[];
    expect(list[0]?.models.map((m) => m.id)).toEqual(["fake-large", "fake-small"]);
  });

  it("rejects providers Rig can't run", async () => {
    const o = setup();
    await expect(newThread(o, { provider: "gemini" })).rejects.toThrow(/isn't supported/);
  });

  it("changes the model only while idle, and treats blank as default", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "slow" });
    await expect(
      o.orch.handle({ type: "thread.setModel", threadId: t.id, model: "m2" }),
    ).rejects.toThrow(/Wait for the current turn/);
    await o.orch.handle({ type: "turn.interrupt", threadId: t.id });
    await waitIdle(o.orch, t.id);
    expect(
      await o.orch.handle({ type: "thread.setModel", threadId: t.id, model: "m2" }),
    ).toMatchObject({ model: "m2" });
    expect(
      await o.orch.handle({ type: "thread.setModel", threadId: t.id, model: "  " }),
    ).toMatchObject({ model: null });
  });

  it("lists provider status and broadcasts refreshes", async () => {
    const o = setup();
    const list = (await o.orch.handle({ type: "providers.list" })) as { id: string }[];
    expect(list.map((p) => p.id)).toEqual(["claude", "codex"]);
    await o.orch.handle({ type: "providers.list", refresh: true });
    expect(o.sent.filter((m) => m.type === "providers")).toHaveLength(2);
  });
});

describe("approvals with agent-provided options", () => {
  it("records the picked option and passes it to the agent", async () => {
    const o = setup();
    const t = await askThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "choose" });
    const req = await pendingApproval(o, t.id);
    expect(req).toMatchObject({ kind: "command", title: "Run ls" });
    expect(req.options?.map((x) => x.id)).toEqual(["once", "always", "no"]);
    await o.orch.handle({
      type: "approval.respond",
      threadId: t.id,
      approvalId: req.approvalId,
      decision: "allow",
      optionId: "always",
    });
    await waitIdle(o.orch, t.id);
    const events = o.store.eventsAfter(t.id, 0);
    expect(events.find((e) => e.type === "approval.resolved")).toMatchObject({
      decision: "allow",
      optionId: "always",
    });
    expect(events.find((e) => e.type === "assistant.text")).toMatchObject({
      text: "picked always",
    });
  });

  it("rejects unknown options and decisions that don't match the option", async () => {
    const o = setup();
    const t = await askThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "choose" });
    const req = await pendingApproval(o, t.id);
    const respond = (decision: "allow" | "deny", optionId?: string) =>
      o.orch.handle({
        type: "approval.respond",
        threadId: t.id,
        approvalId: req.approvalId,
        decision,
        optionId,
      });
    await expect(respond("allow", "bogus")).rejects.toThrow(/isn't one of the options/);
    await expect(respond("allow", "no")).rejects.toThrow(/isn't one of the options/);
    // No optionId: first option of that kind.
    await respond("deny");
    await expect(respond("deny")).rejects.toThrow(/no longer pending/);
    await waitIdle(o.orch, t.id);
    expect(o.store.eventsAfter(t.id, 0).find((e) => e.type === "assistant.text")).toMatchObject({
      text: "picked no",
    });
  });

  it("auto mode picks the first allow option without asking", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "thread.setMode", threadId: t.id, mode: "auto" });
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "choose" });
    await waitIdle(o.orch, t.id);
    const events = o.store.eventsAfter(t.id, 0);
    expect(types(events)).not.toContain("approval.requested");
    expect(events.find((e) => e.type === "assistant.text")).toMatchObject({ text: "picked once" });
  });

  it("stopping a turn denies the pending approval", async () => {
    const o = setup();
    const t = await askThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "choose" });
    await pendingApproval(o, t.id);
    await o.orch.handle({ type: "turn.interrupt", threadId: t.id });
    await waitIdle(o.orch, t.id);
    const events = o.store.eventsAfter(t.id, 0);
    expect(events.find((e) => e.type === "approval.resolved")).toMatchObject({
      decision: "deny",
      optionId: "no",
    });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", outcome: "interrupted" });
  });
});

describe("limits", () => {
  it("stops a turn when the agent goes silent", async () => {
    const o = setup({ idleTimeoutMs: 40 });
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "slow" });
    await waitIdle(o.orch, t.id);
    expect(o.store.eventsAfter(t.id, 0).at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: "error",
      message: expect.stringMatching(/stopped responding/),
    });
  });

  it("stops sooner when the agent never produces any output", async () => {
    const o = setup({ firstOutputTimeoutMs: 40, idleTimeoutMs: 60_000 });
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "mute" });
    await waitIdle(o.orch, t.id);
    expect(o.store.eventsAfter(t.id, 0).at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: "error",
      message: expect.stringMatching(/never responded/),
    });
  });

  it("does not time out while waiting on the user", async () => {
    const o = setup({ idleTimeoutMs: 30 });
    const t = await askThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "use a tool" });
    const req = await pendingApproval(o, t.id);
    await new Promise((r) => setTimeout(r, 120));
    expect(o.orch.isRunning(t.id)).toBe(true);
    await o.orch.handle({
      type: "approval.respond",
      threadId: t.id,
      approvalId: req.approvalId,
      decision: "allow",
    });
    await waitIdle(o.orch, t.id);
    expect(o.store.eventsAfter(t.id, 0).at(-1)).toMatchObject({ outcome: "success" });
  });

  it("caps how many turns run at once", async () => {
    const o = setup({ maxRunning: 1 });
    const a = await newThread(o);
    const b = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: a.id, text: "slow" });
    await expect(o.orch.handle({ type: "turn.send", threadId: b.id, text: "hi" })).rejects.toThrow(
      /already running/,
    );
    await o.orch.shutdown();
  });
});

describe("database migration", () => {
  it("upgrades a Rig 0.1 database without losing threads", () => {
    const dir = mkdtempSync(join(tmpdir(), "rig-mig-"));
    const file = join(dir, "old.db");
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE threads (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL, provider TEXT NOT NULL, session_id TEXT, mode TEXT NOT NULL DEFAULT 'ask',
        status TEXT NOT NULL DEFAULT 'idle', last_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(thread_id, seq));
      INSERT INTO projects VALUES ('p1', 'app', '/tmp/app', 1);
      INSERT INTO threads VALUES ('t1', 'p1', 'Old thread', 'claude', 'sess-1', 'ask', 'idle', 0, 1, 1);
      PRAGMA user_version = 1;
    `);
    old.close();
    const store = new Store(file);
    expect(store.getThread("t1")).toMatchObject({
      title: "Old thread",
      provider: "claude",
      model: null,
      worktree: null,
      archivedAt: null,
      sessionId: "sess-1",
    });
    store.close();
  });
});

describe("rename, archive, search", () => {
  it("renames without reordering, and rejects blank or overlong titles at the protocol level", async () => {
    const o = setup();
    const t = await newThread(o);
    const r = (await o.orch.handle({
      type: "thread.rename",
      threadId: t.id,
      title: "  Better name  ",
    })) as Thread;
    expect(r).toMatchObject({ title: "Better name", updatedAt: t.updatedAt });
    const { Command } = await import("@rigcode/contracts");
    expect(Command.safeParse({ type: "thread.rename", threadId: t.id, title: "   " }).success).toBe(
      false,
    );
    expect(
      Command.safeParse({ type: "thread.rename", threadId: t.id, title: "x".repeat(201) }).success,
    ).toBe(false);
    // A renamed thread keeps its title when the first message arrives.
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "hello" });
    await waitIdle(o.orch, t.id);
    expect(o.store.getThread(t.id)?.title).toBe("Better name");
  });

  it("archives idle threads only; sending a message unarchives", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "slow" });
    await expect(
      o.orch.handle({ type: "thread.setArchived", threadId: t.id, archived: true }),
    ).rejects.toThrow(/Stop the agent/);
    await o.orch.handle({ type: "turn.interrupt", threadId: t.id });
    await waitIdle(o.orch, t.id);
    const a = (await o.orch.handle({
      type: "thread.setArchived",
      threadId: t.id,
      archived: true,
    })) as Thread;
    expect(a.archivedAt).toBeGreaterThan(0);
    expect(o.sent.at(-1)).toMatchObject({ type: "thread.upserted", thread: { id: t.id } });
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "hello again" });
    expect(o.store.getThread(t.id)?.archivedAt).toBeNull();
    await waitIdle(o.orch, t.id);
  });

  it("finds threads by message text, one hit per thread, with literal % and _", async () => {
    const o = setup();
    const a = await newThread(o);
    const b = await newThread(o);
    await o.orch.handle({
      type: "turn.send",
      threadId: a.id,
      text: "fix the LOGIN bug in auth.ts",
    });
    await waitIdle(o.orch, a.id);
    await o.orch.handle({ type: "turn.send", threadId: b.id, text: "100% done with my_var" });
    await waitIdle(o.orch, b.id);
    const hits = (q: string) =>
      o.orch.handle({ type: "thread.search", query: q }) as Promise<
        { threadId: string; snippet: string }[]
      >;
    expect(await hits("login")).toEqual([
      expect.objectContaining({ threadId: a.id, snippet: expect.stringMatching(/LOGIN bug/) }),
    ]);
    expect((await hits("100%")).map((h) => h.threadId)).toEqual([b.id]);
    expect(await hits("%")).toHaveLength(1);
    expect((await hits("y_v")).map((h) => h.threadId)).toEqual([b.id]);
    expect(await hits("_x_")).toEqual([]);
  });

  it("snippets center on the match and mark cut text", async () => {
    const { snippet } = await import("../src/store.js");
    const long = `${"a ".repeat(100)}NEEDLE${" b".repeat(100)}`;
    const s = snippet(long, "needle");
    expect(s).toMatch(/^….*NEEDLE.*…$/);
    expect(s.length).toBeLessThanOrEqual(92);
    expect(snippet("short\n text", "text")).toBe("short text");
  });
});

describe("Wave 3 remote foundations", () => {
  it("host.service reports this process as running with localhost endpoint", async () => {
    const o = setup();
    o.orch.port = 4242;
    o.orch.bindHost = "127.0.0.1";

    const host = await o.orch.handle({ type: "host.service" });
    expect(host).toEqual({
      implemented: true,
      status: {
        state: "running",
        detail: expect.stringMatching(/localhost:4242/),
        updatedAt: expect.any(Number),
        endpoints: [{ label: "Localhost", url: "http://127.0.0.1:4242" }],
      },
    });
  });

  it("environment.list returns local and may include Tailscale without failing", async () => {
    const o = setup();
    o.orch.port = 4242;
    o.orch.bindHost = "127.0.0.1";

    const envs = (await o.orch.handle({ type: "environment.list" })) as {
      implemented: boolean;
      environments: Array<{ id: string; kind: string; port: number; isCurrent?: boolean }>;
    };
    expect(envs.implemented).toBe(true);
    expect(envs.environments[0]).toEqual(
      expect.objectContaining({ id: "local", kind: "local", port: 4242, isCurrent: true }),
    );
    const ts = envs.environments.find((e) => e.id === "tailscale");
    if (ts) {
      expect(ts).toEqual(expect.objectContaining({ kind: "tailscale", port: 4242 }));
    }
  });

  it("relay.status / relay.register stay unavailable without config or Funnel; host.daemon is implemented", async () => {
    const o = setup();

    // Under Vitest, default discovery skips ~/.rigcode/relay.json and Tailscale CLI.
    expect(await o.orch.handle({ type: "relay.status" })).toEqual({
      implemented: false,
      status: {
        availability: "unavailable",
        detail: expect.stringMatching(/relay\.json|Funnel|Connect/i),
        endpoints: [],
        updatedAt: null,
      },
    });
    expect(await o.orch.handle({ type: "relay.register", label: "mobile" })).toEqual({
      implemented: false,
      status: expect.objectContaining({ availability: "unavailable", endpoints: [] }),
    });
    const daemon = (await o.orch.handle({ type: "host.daemon" })) as {
      implemented: boolean;
      status: { state: string; unit: string | null; detail: string | null };
    };
    expect(daemon.implemented).toBe(true);
    // On the CI/dev Mac this probes a real LaunchAgent path; elsewhere soft-fails.
    expect(["not_installed", "stopped", "running", "error", "unavailable"]).toContain(
      daemon.status.state,
    );
    expect(daemon.status.detail).toBeTruthy();

    const gen = (await o.orch.handle({ type: "host.daemon.generate" })) as {
      implemented: boolean;
      kind: string;
      content: string | null;
    };
    expect(gen.implemented).toBe(true);
    if (process.platform === "darwin") {
      expect(gen.kind).toBe("launchd");
      expect(gen.content).toContain("com.rigcode.host");
    }

    // Safety: install without confirm must not claim written/loaded.
    const refused = (await o.orch.handle({
      type: "host.daemon.install",
      confirm: false,
    })) as { written: boolean; loaded: boolean; detail: string | null };
    expect(refused.written).toBe(false);
    expect(refused.loaded).toBe(false);
    expect(refused.detail).toMatch(/confirm/i);
  });

  it("first host.service / environment.list push updated events; identical refresh does not", async () => {
    const o = setup();
    o.orch.port = 4242;
    o.orch.bindHost = "127.0.0.1";

    await o.orch.handle({ type: "host.service" });
    await o.orch.handle({ type: "environment.list" });
    expect(o.sent.filter((m) => m.type === "host.service.updated")).toHaveLength(1);
    expect(o.sent.filter((m) => m.type === "environment.updated")).toHaveLength(1);

    const before = o.sent.length;
    await o.orch.handle({ type: "host.service", refresh: true });
    await o.orch.handle({ type: "environment.list", refresh: true });
    expect(o.sent.slice(before)).toEqual([]);
  });

  it("host.service refresh pushes when status meaningfully changes", async () => {
    const o = setup();
    o.orch.port = 0;
    o.orch.bindHost = "127.0.0.1";

    await o.orch.handle({ type: "host.service" });
    expect(o.sent.filter((m) => m.type === "host.service.updated")).toHaveLength(1);
    expect(o.sent.find((m) => m.type === "host.service.updated")).toMatchObject({
      status: { state: "stopped" },
    });

    o.orch.port = 4242;
    await o.orch.handle({ type: "host.service", refresh: true });
    const pushes = o.sent.filter((m) => m.type === "host.service.updated");
    expect(pushes).toHaveLength(2);
    expect(pushes[1]).toMatchObject({
      type: "host.service.updated",
      status: {
        state: "running",
        endpoints: [{ label: "Localhost", url: "http://127.0.0.1:4242" }],
      },
    });
  });

  it("push.status / register / unregister / test — local registry only, no APNs/FCM", async () => {
    const o = setup();

    expect(await o.orch.handle({ type: "push.status" })).toEqual({
      devices: [],
      implemented: true,
      delivery: "local_registry",
      detail: expect.stringMatching(/APNs|FCM/i),
    });

    const reg = (await o.orch.handle({
      type: "push.register",
      platform: "ios",
      token: "device-token-1",
    })) as { device: { id: string; token: string }; created: boolean; implemented: true };
    expect(reg.created).toBe(true);
    expect(reg.device.token).toBe("device-token-1");

    const listed = (await o.orch.handle({ type: "push.status" })) as {
      devices: Array<{ id: string }>;
    };
    expect(listed.devices).toHaveLength(1);

    const test = (await o.orch.handle({
      type: "push.test",
      title: "Ping",
      body: "Local only",
    })) as { wouldSend: unknown[]; sent: boolean; implemented: boolean };
    expect(test.sent).toBe(false);
    expect(test.implemented).toBe(true);
    expect(test.wouldSend).toEqual([
      {
        deviceId: reg.device.id,
        platform: "ios",
        title: "Ping",
        body: "Local only",
      },
    ]);

    expect(await o.orch.handle({ type: "push.unregister", deviceId: reg.device.id })).toEqual({
      deviceId: reg.device.id,
      deleted: true,
      implemented: true,
    });
    expect(await o.orch.handle({ type: "push.status" })).toMatchObject({ devices: [] });

    await expect(o.orch.handle({ type: "push.unregister", deviceId: "missing" })).rejects.toThrow(
      /not found/i,
    );
  });
});

describe("Wave 4 thread groups", () => {
  it("create / list / update / delete persist groups and skip unknown threadIds", async () => {
    const o = setup();
    const t1 = await newThread(o);
    const t2 = await newThread(o);

    expect(await o.orch.handle({ type: "threadGroups.list" })).toEqual({
      implemented: true,
      groups: [],
    });

    const created = (await o.orch.handle({
      type: "threadGroups.create",
      name: "  Board A  ",
      threadIds: [t1.id, "missing-thread", t2.id, t1.id],
    })) as {
      group: { id: string; name: string; threadIds: string[]; poppedOut: boolean };
      skippedThreadIds: string[];
    };
    expect(created.group.name).toBe("Board A");
    expect(created.group.threadIds).toEqual([t1.id, t2.id]);
    expect(created.skippedThreadIds).toEqual(["missing-thread"]);
    expect(created.group.poppedOut).toBe(false);

    const listed = (await o.orch.handle({ type: "threadGroups.list" })) as {
      implemented: true;
      groups: (typeof created.group)[];
    };
    expect(listed.implemented).toBe(true);
    expect(listed.groups).toHaveLength(1);
    expect(listed.groups[0]).toMatchObject({
      id: created.group.id,
      name: "Board A",
      threadIds: [t1.id, t2.id],
    });

    expect(o.sent.some((m) => m.type === "threadGroups.updated")).toBe(true);

    const updated = (await o.orch.handle({
      type: "threadGroups.update",
      id: created.group.id,
      name: "Board B",
      threadIds: [t2.id, "still-missing"],
    })) as typeof created;
    expect(updated.group.name).toBe("Board B");
    expect(updated.group.threadIds).toEqual([t2.id]);
    expect(updated.skippedThreadIds).toEqual(["still-missing"]);

    // Name-only update leaves membership alone.
    const renamed = (await o.orch.handle({
      type: "threadGroups.update",
      id: created.group.id,
      name: "Board C",
    })) as typeof created;
    expect(renamed.group.name).toBe("Board C");
    expect(renamed.group.threadIds).toEqual([t2.id]);
    expect(renamed.skippedThreadIds).toEqual([]);

    // Pop-out flag persists via update + thread.popOut.
    const flagged = (await o.orch.handle({
      type: "threadGroups.update",
      id: created.group.id,
      poppedOut: true,
    })) as typeof created;
    expect(flagged.group.poppedOut).toBe(true);
    expect(flagged.group.threadIds).toEqual([t2.id]);

    const popped = (await o.orch.handle({
      type: "thread.popOut",
      threadId: t1.id,
      groupId: created.group.id,
    })) as {
      threadId: string;
      groupId: string;
      poppedOut: true;
      implemented: true;
      group: { id: string; poppedOut: boolean };
    };
    expect(popped).toMatchObject({
      threadId: t1.id,
      groupId: created.group.id,
      poppedOut: true,
      implemented: true,
    });
    expect(popped.group.poppedOut).toBe(true);

    const docked = (await o.orch.handle({
      type: "threadGroups.update",
      id: created.group.id,
      poppedOut: false,
    })) as typeof created;
    expect(docked.group.poppedOut).toBe(false);

    const threadOnly = (await o.orch.handle({
      type: "thread.popOut",
      threadId: t1.id,
    })) as { threadId: string; groupId: null; poppedOut: true; implemented: true };
    expect(threadOnly).toEqual({
      threadId: t1.id,
      groupId: null,
      poppedOut: true,
      implemented: true,
    });

    await expect(
      o.orch.handle({ type: "thread.popOut", threadId: "missing-thread" }),
    ).rejects.toThrow(/not found/i);

    // Deleting a member thread drops it from the group via FK cascade.
    await o.orch.handle({ type: "thread.delete", threadId: t2.id });
    expect(o.store.getThreadGroup(created.group.id)?.threadIds).toEqual([]);

    const deleted = await o.orch.handle({
      type: "threadGroups.delete",
      id: created.group.id,
    });
    expect(deleted).toEqual({ id: created.group.id, deleted: true });
    expect(await o.orch.handle({ type: "threadGroups.list" })).toEqual({
      implemented: true,
      groups: [],
    });
  });

  it("update / delete missing groups fail as UserError", async () => {
    const o = setup();
    await expect(
      o.orch.handle({ type: "threadGroups.update", id: "nope", name: "x" }),
    ).rejects.toThrow(/not found/i);
    await expect(o.orch.handle({ type: "threadGroups.delete", id: "nope" })).rejects.toThrow(
      /not found/i,
    );
  });
});

describe("Wave 4 workspace OS", () => {
  it("browser.preview + devices.list + workflows.list + dictation.status are live", async () => {
    const {
      BUILTIN_WORKFLOWS,
      setBrowserPreviewOpenerForTests,
      resetBrowserPreviewForTests,
      setDeviceExecForTests,
      setDevicePlatformForTests,
      setDictationCapabilityForTests,
      setWorkflowsFileForTests,
    } = await import("../src/wave-workspace.js");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    resetBrowserPreviewForTests();
    setBrowserPreviewOpenerForTests(async () => true);
    setDevicePlatformForTests("darwin");
    setDictationCapabilityForTests("unavailable");
    // Force built-ins (no accidental workflows.json from the test data dir).
    setWorkflowsFileForTests(join(mkdtempSync(join(tmpdir(), "rig-orch-wf-")), "missing.json"));
    setDeviceExecForTests(async (bin, args) => {
      if (bin === "xcrun" && args.includes("simctl")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            devices: {
              "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
                {
                  udid: "AAAA-BBBB",
                  name: "iPhone 16",
                  state: "Booted",
                  isAvailable: true,
                },
              ],
            },
          }),
          stderr: "",
        };
      }
      if (bin === "adb") {
        return {
          code: 0,
          stdout:
            "List of devices attached\nemulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64\n",
          stderr: "",
        };
      }
      return { code: 127, stdout: "", stderr: "not found" };
    });
    const o = setup();

    const preview = (await o.orch.handle({
      type: "browser.preview",
      url: "http://localhost:3000/",
      threadId: "t1",
    })) as {
      implemented: true;
      opened: boolean;
      url: string;
      sessions: { url: string; threadId: string | null }[];
    };
    expect(preview).toMatchObject({
      implemented: true,
      opened: true,
      url: "http://localhost:3000/",
    });
    expect(preview.sessions).toHaveLength(1);
    expect(preview.sessions[0]).toMatchObject({
      url: "http://localhost:3000/",
      threadId: "t1",
    });
    expect(o.sent.some((m) => m.type === "browser.preview.updated")).toBe(true);

    expect(await o.orch.handle({ type: "devices.list" })).toEqual({
      implemented: true,
      devices: [
        {
          id: "AAAA-BBBB",
          label: "iPhone 16",
          kind: "simulator",
          platform: "ios",
          online: true,
        },
        {
          id: "emulator-5554",
          label: "sdk gphone64 arm64",
          kind: "emulator",
          platform: "android",
          online: true,
        },
      ],
    });
    expect(await o.orch.handle({ type: "workflows.list" })).toEqual({
      implemented: true,
      workflows: BUILTIN_WORKFLOWS,
    });
    expect(await o.orch.handle({ type: "dictation.status" })).toEqual({
      implemented: true,
      state: {
        status: "unavailable",
        detail: expect.stringMatching(/desktop|microphone|mic/i),
        transcript: null,
      },
    });

    resetBrowserPreviewForTests();
    setBrowserPreviewOpenerForTests(null);
    setDeviceExecForTests(null);
    setDictationCapabilityForTests(null);
    setWorkflowsFileForTests(null);
    setDevicePlatformForTests(null);
  });
});

describe("Wave 5 git universe", () => {
  it("forge.list detects remotes; issues/prStack soft-fail without gh; repos from Store projects", async () => {
    const o = setup();
    const { execFileSync } = await import("node:child_process");
    const { basename } = await import("node:path");
    const sh = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: o.dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    sh("init", "-q");
    sh("remote", "add", "origin", "https://github.com/acme/app.git");
    sh("remote", "add", "gitlab", "git@gitlab.com:acme/app.git");
    sh("remote", "add", "bb", "https://bitbucket.org/acme/app.git");

    // No projects yet → empty workspaces, still implemented.
    expect(await o.orch.handle({ type: "repos.list" })).toEqual({
      implemented: true,
      workspaces: [],
    });

    const project = (await o.orch.handle({ type: "project.add", path: o.dir })) as {
      id: string;
      name: string;
      path: string;
    };

    expect(await o.orch.handle({ type: "forge.list", projectId: project.id })).toEqual({
      implemented: true,
      forges: [
        {
          id: "origin",
          kind: "github",
          label: "GitHub",
          host: "github.com",
          owner: "acme",
          repo: "app",
          url: "https://github.com/acme/app.git",
          isOrigin: true,
        },
        {
          id: "bb",
          kind: "bitbucket",
          label: "Bitbucket",
          host: "bitbucket.org",
          owner: "acme",
          repo: "app",
          url: "https://bitbucket.org/acme/app.git",
          isOrigin: false,
        },
        {
          id: "gitlab",
          kind: "gitlab",
          label: "GitLab",
          host: "gitlab.com",
          owner: "acme",
          repo: "app",
          url: "git@gitlab.com:acme/app.git",
          isOrigin: false,
        },
      ],
    });

    // No projectId → implemented with empty list (nothing to inspect).
    expect(await o.orch.handle({ type: "forge.list" })).toEqual({
      implemented: true,
      forges: [],
    });

    // No projectId → nothing to inspect (tracker none, still implemented).
    expect(await o.orch.handle({ type: "issues.list", query: "ENG" })).toEqual({
      implemented: true,
      issues: [],
      tracker: "none",
    });
    // GitHub origin without injectable gh: prefer github when gh works, else Linear/Jira/none.
    // Never stub implemented:false.
    const issues = (await o.orch.handle({
      type: "issues.list",
      projectId: project.id,
      query: "bug",
    })) as { implemented: boolean; tracker?: string; issues: unknown[] };
    expect(issues.implemented).toBe(true);
    expect(["github", "linear", "jira", "none"]).toContain(issues.tracker);
    expect(Array.isArray(issues.issues)).toBe(true);

    // No projectId → empty stacks, still implemented.
    expect(await o.orch.handle({ type: "prStack.list" })).toEqual({
      implemented: true,
      stacks: [],
    });
    // GitHub origin without injectable gh: soft-fail empty or real stacks — never stub.
    const stacks = (await o.orch.handle({
      type: "prStack.list",
      projectId: project.id,
    })) as { implemented: boolean; stacks: unknown[] };
    expect(stacks.implemented).toBe(true);
    expect(Array.isArray(stacks.stacks)).toBe(true);

    expect(await o.orch.handle({ type: "repos.list" })).toEqual({
      implemented: true,
      workspaces: [
        {
          id: "rig-projects",
          label: "Rig projects",
          roots: [
            {
              id: project.id,
              path: project.path,
              label: project.name || basename(o.dir),
              projectId: project.id,
              online: null,
            },
          ],
        },
      ],
    });
  });
});

describe("branching and the token saver", () => {
  it("branches from a finished turn into a new thread on a forked session", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "first" });
    await waitIdle(o.orch, t.id);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "second" });
    await waitIdle(o.orch, t.id);
    const events = o.store.eventsAfter(t.id, 0);
    const firstReply = events.find((e) => e.type === "assistant.text");
    const branch = (await o.orch.handle({
      type: "thread.branch",
      threadId: t.id,
      seq: firstReply?.seq ?? 0,
    })) as Thread;
    expect(branch.parentThreadId).toBe(t.id);
    expect(branch.sessionId).toMatch(/^fake-session-fork-fake-turn-/);
    const copied = o.store.eventsAfter(branch.id, 0);
    // Only the first turn comes along, then a note; its cost stays with the original thread.
    expect(
      copied
        .filter((e) => e.type === "user.message")
        .map((e) => e.type === "user.message" && e.text),
    ).toEqual(["first"]);
    expect(copied.at(-1)?.type).toBe("notice");
    expect(o.store.getThread(branch.id)?.costUsd).toBe(0);
  });

  it("turns the saver on per thread and gives other agents the note once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rig-test-"));
    const store = new Store(join(dir, "t.db"));
    const orch = new Orchestrator(
      store,
      new ProviderRegistry({ gemini: { ...fakeProvider, name: "Gemini" } }, []),
      () => {},
    );
    const project = (await orch.handle({ type: "project.add", path: dir })) as { id: string };
    const t = (await orch.handle({
      type: "thread.create",
      projectId: project.id,
      provider: "gemini",
      saveTokens: true,
    })) as Thread;
    expect(t.saveTokens).toBe(true);
    for (const text of ["one", "two"]) {
      await orch.handle({ type: "turn.send", threadId: t.id, text });
      await waitIdle(orch, t.id);
    }
    const replies = store
      .eventsAfter(t.id, 0)
      .flatMap((e) => (e.type === "assistant.text" ? [e.text] : []));
    expect(replies[0]).toContain("Token saver is on");
    expect(replies[1]).not.toContain("Token saver is on");
    const off = (await orch.handle({
      type: "thread.setSaveTokens",
      threadId: t.id,
      on: false,
    })) as Thread;
    expect(off.saveTokens).toBe(false);
  });
});

describe("fresh start", () => {
  it("summarizes, starts a new thread, and sends the summary with its first message", async () => {
    const o = setup();
    const t = await newThread(o);
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "build the thing" });
    await waitIdle(o.orch, t.id);
    const fresh = (await o.orch.handle({ type: "thread.freshStart", threadId: t.id })) as Thread;
    expect(fresh.parentThreadId).toBe(t.id);
    expect(fresh.sessionId).toBeNull();
    await o.orch.handle({ type: "turn.send", threadId: fresh.id, text: "carry on" });
    await waitIdle(o.orch, fresh.id);
    const reply = o.store
      .eventsAfter(fresh.id, 0)
      .flatMap((e) => (e.type === "assistant.text" ? [e.text] : []))[0];
    // The fake agent echoes its prompt: the summary came along, then the new message.
    expect(reply).toContain("Context carried over");
    expect(reply).toContain("Write a handoff summary");
    expect(reply).toContain("carry on");
  });
});
