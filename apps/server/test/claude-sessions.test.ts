import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { ClaudeSessions } from "../src/providers/claude.js";
import type { TurnInput } from "../src/providers/types.js";

/** A fake Claude Code: answers each message with a text delta and a result. */
function fakeClaude(gone: { ids?: string[]; as?: "exit" | "result" } = {}) {
  const started: { resume?: string; cwd: string }[] = [];
  let closed = 0;
  const start = ((params: {
    prompt: AsyncIterable<SDKUserMessage>;
    options: { resume?: string; cwd: string; stderr?: (d: string) => void };
  }) => {
    started.push({ resume: params.options.resume, cwd: params.options.cwd });
    const id = params.options.resume ?? `s${started.length}`;
    let alive = true;
    const missing = !!params.options.resume && !!gone.ids?.includes(params.options.resume);
    async function* run(): AsyncGenerator<SDKMessage> {
      let first = true;
      for await (const m of params.prompt) {
        if (!alive) return;
        if (missing) {
          const text = `No conversation found with session ID: ${id}`;
          if (gone.as === "result") {
            yield {
              type: "result",
              subtype: "success",
              is_error: true,
              result: text,
              duration_ms: 1,
            } as unknown as SDKMessage;
            continue;
          }
          params.options.stderr?.(text);
          throw new Error("Claude Code process exited with code 1");
        }
        if (first)
          yield {
            type: "system",
            subtype: "init",
            session_id: id,
            model: "x",
          } as unknown as SDKMessage;
        first = false;
        const text = (m.message.content as { type: string; text?: string }[])[0]?.text ?? "";
        if (text === "hang") await new Promise(() => {});
        yield {
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: `re:${text}` },
          },
        } as unknown as SDKMessage;
        if (text === "bg" || text === "bgdie")
          yield {
            type: "system",
            subtype: "task_started",
            task_id: "t1",
            task_type: "local_bash",
            is_backgrounded: true,
          } as unknown as SDKMessage;
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 1,
        } as unknown as SDKMessage;
        // The process ends by itself after the reply, with its background work still running.
        if (text === "bgdie") {
          await new Promise((r) => setTimeout(r, 20));
          return;
        }
        // Background work that finishes after the reply: Claude Code answers it by itself.
        if (text === "bg") {
          await new Promise((r) => setTimeout(r, 20));
          yield {
            type: "system",
            subtype: "task_notification",
            task_id: "t1",
          } as unknown as SDKMessage;
          yield {
            type: "stream_event",
            parent_tool_use_id: null,
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "later" },
            },
          } as unknown as SDKMessage;
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            duration_ms: 1,
          } as unknown as SDKMessage;
        }
      }
    }
    const gen = run();
    return Object.assign(gen, {
      setPermissionMode: async () => {},
      setModel: async () => {},
      close: () => {
        alive = false;
        closed++;
      },
    });
  }) as unknown as ConstructorParameters<typeof ClaudeSessions>[0];
  return { start, started, closedCount: () => closed };
}

const turn = (
  prompt: string,
  sessionId: string | null,
  extra: Partial<TurnInput> = {},
): TurnInput => ({
  cwd: "/repo",
  prompt,
  images: [],
  sessionId,
  model: null,
  mode: "ask",
  signal: new AbortController().signal,
  requestApproval: async () => ({ decision: "allow", optionId: "allow" }),
  ...extra,
});

async function collect(it: AsyncIterable<unknown>) {
  const out: unknown[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("Claude sessions", () => {
  it("keeps one process open across a thread's messages", async () => {
    const fake = fakeClaude();
    const pool = new ClaudeSessions(fake.start);
    const first = await collect(pool.runTurn(turn("hi", null)));
    expect(first).toContainEqual({ kind: "delta", text: "re:hi" });
    const sid = (
      first.find((o) => (o as { kind: string }).kind === "session") as { sessionId: string }
    ).sessionId;
    const second = await collect(pool.runTurn(turn("again", sid)));
    expect(second).toContainEqual({ kind: "delta", text: "re:again" });
    expect(fake.started).toHaveLength(1);
    expect(pool.size).toBe(1);
    pool.closeAll();
  });

  it("hands over a reply Claude Code starts by itself after the turn", async () => {
    const fake = fakeClaude();
    const pool = new ClaudeSessions(fake.start);
    const heard: string[] = [];
    const followed: Promise<unknown[]>[] = [];
    pool.onFollowUp((id) => {
      heard.push(id);
      followed.push(collect(pool.runTurn(turn("", id, { followUp: true }))));
    });
    await collect(pool.runTurn(turn("bg", null)));
    await new Promise((r) => setTimeout(r, 60));
    expect(heard).toEqual(["s1"]);
    const out = (await followed[0]) ?? [];
    expect(out).toContainEqual({ kind: "delta", text: "later" });
    expect(out.at(-1)).toMatchObject({ body: { type: "turn.completed", outcome: "success" } });
    // The next message gets its own answer.
    const next = await collect(pool.runTurn(turn("next", "s1")));
    expect(next).toContainEqual({ kind: "delta", text: "re:next" });
    pool.closeAll();
  });

  it("reports background work as it starts and finishes", async () => {
    const fake = fakeClaude();
    const pool = new ClaudeSessions(fake.start);
    const heard: [string, number][] = [];
    pool.onBackground((id, tasks) => heard.push([id, tasks]));
    await collect(pool.runTurn(turn("bg", null)));
    expect(heard).toEqual([["s1", 1]]);
    await new Promise((r) => setTimeout(r, 60));
    expect(heard).toEqual([
      ["s1", 1],
      ["s1", 0],
    ]);
    pool.closeAll();
  });

  it("clears background work when the process ends by itself", async () => {
    const fake = fakeClaude();
    const pool = new ClaudeSessions(fake.start);
    const heard: [string, number][] = [];
    pool.onBackground((id, tasks) => heard.push([id, tasks]));
    await collect(pool.runTurn(turn("bgdie", null)));
    await new Promise((r) => setTimeout(r, 60));
    expect(heard).toEqual([
      ["s1", 1],
      ["s1", 0],
    ]);
    pool.closeAll();
  });

  it("shows a reply nobody picked up before the next answer, not instead of it", async () => {
    const fake = fakeClaude();
    const pool = new ClaudeSessions(fake.start);
    await collect(pool.runTurn(turn("bg", null)));
    await new Promise((r) => setTimeout(r, 60));
    const next = await collect(pool.runTurn(turn("next", "s1")));
    const texts = next.flatMap((o) =>
      (o as { kind: string }).kind === "delta" ? [(o as { text: string }).text] : [],
    );
    expect(texts).toEqual(["later", "re:next"]);
    pool.closeAll();
  });

  it("closes the process on Stop and resumes in a new one next time", async () => {
    const fake = fakeClaude();
    const pool = new ClaudeSessions(fake.start);
    await collect(pool.runTurn(turn("hi", null)));
    const ac = new AbortController();
    const running = collect(pool.runTurn(turn("hang", "s1", { signal: ac.signal })));
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    // The hung fake never answers again; Stop still ends the turn.
    await running;
    expect(fake.closedCount()).toBe(1);
    await collect(pool.runTurn(turn("after", "s1")));
    expect(fake.started.map((s) => s.resume)).toEqual([undefined, "s1"]);
    pool.closeAll();
  });

  for (const as of ["exit", "result"] as const)
    it(`starts a new session when the stored one is gone (${as})`, async () => {
      const fake = fakeClaude({ ids: ["old"], as });
      const pool = new ClaudeSessions(fake.start);
      const out = (await collect(pool.runTurn(turn("hi", "old")))) as {
        kind: string;
        sessionId?: string;
        text?: string;
        body?: { type: string; outcome?: string; text?: string };
      }[];
      expect(fake.started.map((s) => s.resume)).toEqual(["old", undefined]);
      const notice = out.find((o) => o.body?.type === "notice");
      expect(notice?.body?.text).toMatch(/couldn't be found/);
      expect(out.find((o) => o.kind === "session")?.sessionId).toBe("s2");
      expect(out).toContainEqual({ kind: "delta", text: "re:hi" });
      expect(out.find((o) => o.body?.type === "turn.completed")?.body?.outcome).toBe("success");
      pool.closeAll();
    });

  it("doesn't drop the session for other failures", async () => {
    const start = ((params: { options: { stderr?: (d: string) => void } }) => {
      // biome-ignore lint/correctness/useYield: fails before its first message, as Claude Code does
      async function* run(): AsyncGenerator<SDKMessage> {
        params.options.stderr?.("API Error: 529 overloaded");
        throw new Error("Claude Code process exited with code 1");
      }
      return Object.assign(run(), {
        setPermissionMode: async () => {},
        setModel: async () => {},
        close: () => {},
      });
    }) as unknown as ConstructorParameters<typeof ClaudeSessions>[0];
    const pool = new ClaudeSessions(start);
    await expect(collect(pool.runTurn(turn("hi", "old")))).rejects.toThrow(/overloaded/);
    pool.closeAll();
  });

  it("starts a new process when the folder changes", async () => {
    const fake = fakeClaude();
    const pool = new ClaudeSessions(fake.start);
    await collect(pool.runTurn(turn("hi", null)));
    await collect(pool.runTurn(turn("there", "s1", { cwd: "/other" })));
    expect(fake.started).toEqual([
      { resume: undefined, cwd: "/repo" },
      { resume: "s1", cwd: "/other" },
    ]);
    pool.closeAll();
  });
});
