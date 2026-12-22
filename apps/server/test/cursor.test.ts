import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ThreadEvent } from "@rigcode/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { Orchestrator } from "../src/orchestrator.js";
import {
  createCursorProvider,
  cursorToolCard,
  newCursorTurnState,
  translateCursor,
  unwrapTool,
} from "../src/providers/cursor.js";
import { fakeProvider } from "../src/providers/fake.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { Store } from "../src/store.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-cursor.mjs", import.meta.url));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((f) => f()));
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean, ms = 8000) => {
  for (let t = 0; t < ms && !cond(); t += 10) await sleep(10);
  if (!cond()) throw new Error("timed out waiting");
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "rig-cursor-"));
  process.env.FAKE_CURSOR_DIR = join(dir, "chats");
  const logs: string[] = [];
  const cursor = createCursorProvider({
    command: () => process.execPath,
    args: [FAKE],
    log: (m) => logs.push(m),
  });
  const store = new Store(join(dir, "t.db"));
  const orch = new Orchestrator(
    store,
    new ProviderRegistry({ claude: fakeProvider, cursor }, []),
    () => {},
  );
  cleanups.push(() => orch.shutdown());
  const thread = async (mode: "ask" | "auto_edits" | "auto" | "full" = "ask", model?: string) => {
    const p = (await orch.handle({ type: "project.add", path: dir })) as { id: string };
    const t = (await orch.handle({
      type: "thread.create",
      projectId: p.id,
      provider: "cursor",
      model: model ?? null,
    })) as { id: string };
    // createThread defaults to auto; set the requested mode explicitly.
    await orch.handle({ type: "thread.setMode", threadId: t.id, mode });
    return t.id;
  };
  const evs = (t: string) => store.eventsAfter(t, 0);
  const turn = async (t: string, text: string) => {
    const before = evs(t).length;
    await orch.handle({ type: "turn.send", threadId: t, text });
    await waitFor(() => !orch.isRunning(t));
    return evs(t).slice(before);
  };
  return { orch, store, logs, thread, evs, turn };
}
const last = (e: ThreadEvent[]) => e.at(-1) as Extract<ThreadEvent, { type: "turn.completed" }>;
const texts = (e: ThreadEvent[]) =>
  e.filter((x) => x.type === "assistant.text").map((x) => (x as { text: string }).text);

describe("Cursor adapter (fake CLI)", () => {
  it("runs read-only in Ask mode and with --force in Auto mode", async () => {
    const c = setup();
    const ro = await c.thread("ask");
    expect(texts(await c.turn(ro, "hi"))[0]).toBe("mode=ask ");
    const auto = await c.thread("auto");
    expect(texts(await c.turn(auto, "hi"))[0]).toBe("mode=force ");
    const full = await c.thread("full");
    expect(texts(await c.turn(full, "hi"))[0]).toBe("mode=force ");
    const edits = await c.thread("auto_edits");
    expect(texts(await c.turn(edits, "hi"))[0]).toBe("mode=ask ");
    expect(c.evs(edits).some((e) => e.type === "notice" && /read-only/i.test(e.text))).toBe(true);
  });

  it("records session, thinking, tools and the reply; resumes the same chat", async () => {
    const c = setup();
    const t = await c.thread("auto", "sonnet-4");
    const evs = await c.turn(t, "think tool pb");
    expect(evs.map((e) => e.type)).toEqual([
      "user.message",
      "turn.started",
      "session.init",
      "reasoning.text",
      "assistant.text",
      "tool.call",
      "tool.result",
      "tool.call",
      "tool.result",
      "assistant.text",
      "turn.completed",
    ]);
    expect(evs[2]).toMatchObject({ model: "sonnet-4" });
    expect(evs[5]).toMatchObject({ name: "Bash", input: { command: "ls" } });
    expect(evs[6]).toMatchObject({ isError: false, content: "a.txt\n" });
    expect(evs[7]).toMatchObject({ name: "Read", input: { file_path: "/x/readme.md" } });
    expect(evs[8]).toMatchObject({ content: "# Hi" });
    expect(last(evs)).toMatchObject({ outcome: "success", durationMs: 9 });
    const again = await c.turn(t, "again");
    expect(again.map((e) => e.type)).not.toContain("session.init");
  });

  it("keeps the result even when the last line has no newline", async () => {
    const c = setup();
    const t = await c.thread();
    expect(last(await c.turn(t, "nolf"))).toMatchObject({ outcome: "success" });
  });

  it("starts a new chat with a notice when the old one is gone", async () => {
    const c = setup();
    const t = await c.thread();
    await c.turn(t, "one");
    c.store.updateThread(t, { sessionId: "chat-deleted" });
    const evs = await c.turn(t, "two");
    expect(evs.find((e) => e.type === "notice")).toMatchObject({
      text: expect.stringMatching(/couldn't be resumed/),
    });
    expect(evs.map((e) => e.type)).toContain("session.init");
    expect(last(evs)).toMatchObject({ outcome: "success" });
  });

  it("keeps the chat when resuming fails for another reason (signed out)", async () => {
    const c = setup();
    const t = await c.thread();
    await c.turn(t, "one");
    const before = c.store.getThread(t)?.sessionId;
    const evs = await c.turn(t, "unauth");
    expect(evs.find((e) => e.type === "notice" && /resumed/.test(String(e.text)))).toBeUndefined();
    expect(last(evs)).toMatchObject({ outcome: "error" });
    expect(c.store.getThread(t)?.sessionId).toBe(before);
  });

  it("explains sign-in problems and other failures with stderr", async () => {
    const c = setup();
    const t = await c.thread();
    expect(last(await c.turn(t, "unauth"))).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/not signed in.*cursor-agent login/s),
    });
    expect(last(await c.turn(t, "fail"))).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/model overloaded/),
    });
    expect(last(await c.turn(t, "crash"))).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/panic: fake cursor crash/),
    });
  });

  it("stops a running turn by killing the process", async () => {
    const c = setup();
    const t = await c.thread();
    void c.orch.handle({ type: "turn.send", threadId: t, text: "slow" });
    await waitFor(() => c.evs(t).some((e) => e.type === "session.init"));
    await c.orch.handle({ type: "turn.interrupt", threadId: t });
    await waitFor(() => !c.orch.isRunning(t));
    expect(last(c.evs(t))).toMatchObject({ outcome: "interrupted" });
  });
});

describe("Cursor translation", () => {
  it("unwraps both tool call shapes", () => {
    expect(unwrapTool({ shellToolCall: { args: { command: "ls" } } })).toMatchObject({
      kind: "shellToolCall",
      args: { command: "ls" },
    });
    expect(
      unwrapTool({ tool: { case: "readToolCall", value: { args: { path: "/a" } } } }),
    ).toMatchObject({ kind: "readToolCall", args: { path: "/a" } });
    expect(unwrapTool({ function: { name: "custom", arguments: '{"x":1}' } })).toMatchObject({
      kind: "custom",
      args: { x: 1 },
    });
    expect(unwrapTool(null)).toMatchObject({ kind: "unknown" });
  });

  it("maps tools to cards", () => {
    expect(cursorToolCard("writeToolCall", { path: "/a", fileText: "x" })).toEqual({
      name: "Write",
      input: { file_path: "/a", content: "x" },
    });
    expect(cursorToolCard("grepToolCall", { pattern: "foo" })).toEqual({
      name: "Grep",
      input: { pattern: "foo" },
    });
    expect(cursorToolCard("mysteryToolCall", { a: 1 })).toEqual({
      name: "mystery",
      input: { a: 1 },
    });
  });

  it("flags failed results and unknown message types once", () => {
    const s = newCursorTurnState();
    const warns: string[] = [];
    const r = translateCursor(
      {
        type: "tool_call",
        subtype: "completed",
        call_id: "c",
        tool_call: {
          shellToolCall: {
            args: { command: "x" },
            result: { success: { stdout: "", exitCode: 3 } },
          },
        },
      },
      s,
    );
    expect(r.outputs.at(-1)).toMatchObject({
      body: { type: "tool.result", isError: true, content: "(exit code 3)" },
    });
    translateCursor({ type: "hologram" }, s, (w) => warns.push(w));
    translateCursor({ type: "hologram" }, s, (w) => warns.push(w));
    expect(warns).toHaveLength(1);
    expect(
      translateCursor({ type: "result", is_error: true, result: "boom" }, s).completed,
    ).toMatchObject({ outcome: "error", message: "boom" });
  });
});
