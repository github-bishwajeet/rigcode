import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { translate } from "../src/providers/claude.js";

const stream = (delta: unknown) =>
  ({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta },
  }) as unknown as SDKMessage;

describe("claude translate", () => {
  it("keeps the error text of a failed result (signed out, API errors)", () => {
    const m = {
      type: "result",
      subtype: "success",
      is_error: true,
      result: "Invalid API key · Please run /login",
      duration_ms: 5,
      total_cost_usd: 0,
    } as unknown as Parameters<typeof translate>[0];
    const [out] = [...translate(m)];
    expect(out).toMatchObject({
      kind: "event",
      body: {
        type: "turn.completed",
        outcome: "error",
        message: "Invalid API key · Please run /login",
      },
    });
  });

  it("streams answer text and thinking separately", () => {
    expect([...translate(stream({ type: "text_delta", text: "Hi" }))]).toEqual([
      { kind: "delta", text: "Hi" },
    ]);
    expect([...translate(stream({ type: "thinking_delta", thinking: "Hmm" }))]).toEqual([
      { kind: "delta", text: "Hmm", reasoning: true },
    ]);
  });

  it("records finished thinking as a reasoning event", () => {
    const m = {
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [
          { type: "thinking", thinking: " Look at the tests first. ", signature: "" },
          { type: "text", text: "Done." },
        ],
      },
    } as unknown as SDKMessage;
    expect([...translate(m)]).toEqual([
      { kind: "event", body: { type: "reasoning.text", text: "Look at the tests first." } },
      { kind: "event", body: { type: "assistant.text", text: "Done." } },
    ]);
  });
});

describe("claude always-allow", () => {
  it("allows per site, all edits, or a suggested command prefix", async () => {
    const { alwaysFor } = await import("../src/providers/claude.js");
    expect(alwaysFor("WebFetch", { url: "https://docs.example.com/a" })).toEqual({
      key: "WebFetch:docs.example.com",
      label: "Always allow docs.example.com",
    });
    expect(alwaysFor("Write", {})?.key).toBe("edits");
    expect(
      alwaysFor("Bash", { command: "npm test -- x" }, [
        {
          type: "addRules",
          behavior: "allow",
          destination: "localSettings",
          rules: [{ toolName: "Bash", ruleContent: "npm test:*" }],
        },
      ]),
    ).toEqual({ key: "Bash:npm test", label: "Always allow npm test" });
    expect(alwaysFor("Bash", { command: "rm -rf x" })).toBeUndefined();
  });
});

describe("claude todos", () => {
  it("turns TodoWrite into a plan update", () => {
    const m = {
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "Read code", activeForm: "Reading code", status: "completed" },
                { content: "Fix bug", activeForm: "Fixing the bug", status: "in_progress" },
                { content: "Test", activeForm: "Testing", status: "pending" },
              ],
            },
          },
        ],
      },
    } as unknown as SDKMessage;
    expect([...translate(m)]).toEqual([
      {
        kind: "event",
        body: {
          type: "plan.updated",
          steps: [
            { text: "Read code", status: "completed" },
            { text: "Fixing the bug", status: "in_progress" },
            { text: "Test", status: "pending" },
          ],
        },
      },
    ]);
  });
});

describe("claude tasks", () => {
  it("rebuilds the plan from TaskCreate and TaskUpdate", async () => {
    const { newTaskList } = await import("../src/providers/claude.js");
    const tasks = newTaskList();
    const call = (id: string, name: string, input: unknown) =>
      ({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id, name, input }] },
      }) as unknown as SDKMessage;
    const result = (id: string, text: string, structured?: unknown) =>
      ({
        type: "user",
        parent_tool_use_id: null,
        tool_use_result: structured,
        message: { content: [{ type: "tool_result", tool_use_id: id, content: text }] },
      }) as unknown as SDKMessage;
    expect([...translate(call("c1", "TaskCreate", { subject: "Write a" }), tasks)]).toEqual([]);
    expect([...translate(result("c1", "Task #1 created successfully: Write a"), tasks)]).toEqual([
      {
        kind: "event",
        body: { type: "plan.updated", steps: [{ text: "Write a", status: "pending" }] },
      },
    ]);
    translate(call("c2", "TaskCreate", { subject: "Write b" }), tasks).next();
    [...translate(result("c2", "", { task: { id: "2", subject: "Write b" } }), tasks)];
    const upd = [
      ...translate(
        call("u1", "TaskUpdate", { taskId: "1", status: "in_progress", activeForm: "Writing a" }),
        tasks,
      ),
    ];
    expect(upd).toEqual([
      {
        kind: "event",
        body: {
          type: "plan.updated",
          steps: [
            { text: "Writing a", status: "in_progress" },
            { text: "Write b", status: "pending" },
          ],
        },
      },
    ]);
    // The update's own result isn't shown.
    expect([...translate(result("u1", "Updated task #1 status"), tasks)]).toEqual([]);
  });
});

describe("per-turn usage", () => {
  it("takes each turn's share of Claude's running totals", async () => {
    const { sumModelUsage, turnShare } = await import("../src/providers/claude.js");
    const before = sumModelUsage(20, {
      opus: {
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadInputTokens: 90_000,
        cacheCreationInputTokens: 4000,
      },
    });
    const now = sumModelUsage(20.4, {
      opus: {
        inputTokens: 1200,
        outputTokens: 900,
        cacheReadInputTokens: 150_000,
        cacheCreationInputTokens: 5000,
        contextWindow: 200_000,
      },
      haiku: { inputTokens: 300, outputTokens: 100 },
    });
    expect(now.window).toBe(200_000);
    expect(turnShare(before, now)).toEqual({
      turnCostUsd: 0.4,
      usage: { input: 500, output: 500, cacheRead: 60_000, cacheWrite: 1000 },
    });
    // A /clear restarts the counter: the new total is all this turn's.
    expect(turnShare(now, sumModelUsage(0.1, {})).turnCostUsd).toBe(0.1);
  });
});
