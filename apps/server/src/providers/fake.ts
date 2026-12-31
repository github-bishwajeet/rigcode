import { agentEnv } from "../guard.js";
import { vaultEnv } from "../vault.js";
import type { ProviderAdapter, ProviderOutput, TurnInput } from "./types.js";

const fakeDetect = async () => ({
  ok: true,
  installed: true,
  version: "1.0.0",
  signedIn: true,
  detail: "Fake provider for tests",
  fix: null,
});

/**
 * Deterministic provider for tests and offline UI work (RIG_PROVIDER=fake).
 * Prompt keywords: "tool" → asks approval for a Write; "slow" → waits until interrupted
 * (after a session event); "mute" → waits with no output at all; "fail" → throws;
 * "choose" → approval with agent-provided options; "stream" → a long markdown reply, streamed
 * slowly; "big" → reports a nearly full context; "secretenv" → names the vault secrets an agent
 * started here would have in its environment, with their lengths (never the values).
 */
export const fakeProvider: ProviderAdapter = {
  id: "fake",
  name: "Fake",
  capabilities: { approvals: "per-tool", resume: true },
  detect: fakeDetect,
  listModels: async () => [
    { id: "fake-large", label: "Fake Large" },
    { id: "fake-small", label: "Fake Small" },
  ],
  fork: async ({ sessionId, turnRef }) => `${sessionId}-fork-${turnRef}`,
  async *runTurn(input: TurnInput): AsyncGenerator<ProviderOutput> {
    if (input.prompt.includes("mute")) {
      if (!input.signal.aborted)
        await new Promise<void>((resolve) =>
          input.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      return;
    }
    yield {
      kind: "session",
      sessionId: input.sessionId ?? "fake-session",
      model: input.model ?? "fake-model",
    };
    if (input.prompt.includes("fail")) throw new Error("fake failure");
    if (input.prompt.includes("secretenv")) {
      const env = agentEnv(process.env, {}, input.cwd);
      const names = Object.keys(vaultEnv(input.cwd)).sort();
      const text = `Secrets in my environment: ${names.map((n) => `${n} (${env[n]?.length ?? 0} characters)`).join(", ") || "none"}`;
      yield { kind: "event", body: { type: "assistant.text", text } };
      yield { kind: "event", body: { type: "turn.completed", outcome: "success", durationMs: 1 } };
      return;
    }
    if (input.prompt.includes("slow")) {
      if (!input.signal.aborted)
        await new Promise<void>((resolve) =>
          input.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      return;
    }
    if (input.prompt.includes("choose")) {
      const answer = await input.requestApproval(
        {
          toolName: "Bash",
          input: { command: "ls" },
          kind: "command",
          title: "Run ls",
          options: [
            { id: "once", label: "Allow once", kind: "allow" },
            { id: "always", label: "Always allow", kind: "allow" },
            { id: "no", label: "Reject", kind: "deny" },
          ],
        },
        input.signal,
      );
      yield { kind: "event", body: { type: "assistant.text", text: `picked ${answer.optionId}` } };
    }
    if (input.prompt.includes("cmd")) {
      const cmdInput = { command: "echo hi" };
      const { decision } = await input.requestApproval(
        { toolName: "Bash", input: cmdInput, kind: "command" },
        input.signal,
      );
      yield {
        kind: "event",
        body: { type: "assistant.text", text: decision === "allow" ? "ran cmd" : "denied cmd" },
      };
    }
    if (input.prompt.includes("tool")) {
      const toolInput = { file_path: `${input.cwd}/fake.txt`, content: "hello\n" };
      const { decision } = await input.requestApproval(
        { toolName: "Write", input: toolInput, kind: "file" },
        input.signal,
      );
      yield {
        kind: "event",
        body: { type: "tool.call", toolUseId: "t1", name: "Write", input: toolInput },
      };
      yield {
        kind: "event",
        body: {
          type: "tool.result",
          toolUseId: "t1",
          isError: decision === "deny",
          content: decision === "allow" ? "File written" : "The user denied this action.",
        },
      };
    }
    if (input.prompt.includes("stream")) {
      const parts: string[] = [];
      for (let i = 1; i <= 40; i++) {
        parts.push(
          `## Part ${i}\n\nSome text for part ${i}, long enough to wrap across a line or two in the chat. `,
        );
        parts.push(
          `- a list item\n- another one with \`code\`\n\n\`\`\`ts\nconst part = ${i};\n\`\`\`\n\n`,
        );
      }
      const text = parts.join("");
      for (const chunk of text.match(/[\s\S]{1,12}/g) ?? []) {
        if (input.signal.aborted) return;
        yield { kind: "delta", text: chunk };
        await new Promise((r) => setTimeout(r, 15));
      }
      yield { kind: "event", body: { type: "assistant.text", text } };
      yield {
        kind: "event",
        body: { type: "turn.completed", outcome: "success", costUsd: 0, tokens: 1, durationMs: 1 },
      };
      return;
    }
    const reply = `You said: ${input.prompt}`;
    for (const word of reply.split(/(?<= )/)) yield { kind: "delta", text: word };
    yield { kind: "event", body: { type: "assistant.text", text: reply } };
    yield {
      kind: "event",
      body: {
        type: "turn.completed",
        outcome: "success",
        costUsd: 0.012,
        tokens: 1500,
        durationMs: 1,
        turnRef: `fake-turn-${reply.length}`,
        turnCostUsd: 0.012,
        usage: { input: 900, output: 600, cacheRead: 12_000, cacheWrite: 0 },
        contextTokens: input.prompt.includes("big") ? 130_000 : 14_000,
        contextWindow: 200_000,
      },
    };
  },
};
