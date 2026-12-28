import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ModelOption, ProviderId } from "@rigcode/contracts";
import type { ProviderAdapter, ProviderOutput, TurnInput } from "./types.js";

/**
 * Scripted agents for product videos and screenshots (RIG_PROVIDER=demo, RIG_DEMO_SCRIPT=file).
 * Each turn plays steps from the script: thinking, reading files, running commands, edits that
 * really change the project (so Changes shows a true diff) behind the usual approval, and a
 * streamed reply. Nothing reaches a real agent. Off unless both variables are set.
 */
export type DemoStep =
  | { think: string; ms?: number }
  | { read: string; ms?: number }
  | { bash: string; output?: string; ms?: number }
  | { edit: { file: string; old: string; new: string }; ms?: number }
  | { write: { file: string; content: string }; ms?: number }
  | { say: string; ms?: number };

export type DemoTurn = {
  /** Agent this turn is for; any agent when left out. */
  provider?: ProviderId;
  /** Plays when the message contains this text (case is ignored). */
  match: string;
  steps: DemoStep[];
  costUsd?: number;
  tokens?: number;
};

export type DemoScript = {
  /** Models each agent offers, by agent id. */
  models?: Partial<Record<string, ModelOption[]>>;
  turns: DemoTurn[];
};

export function loadDemoScript(path: string): DemoScript {
  const script = JSON.parse(readFileSync(path, "utf8")) as DemoScript;
  if (!Array.isArray(script.turns)) throw new Error(`${path}: "turns" must be a list`);
  return script;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    if (signal.aborted) return done();
    const t = setTimeout(done, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        done();
      },
      { once: true },
    );
  });

/** A path inside the project; scripts can't write outside it. */
function inProject(cwd: string, file: string): string {
  const full = resolve(cwd, file);
  const rel = relative(cwd, full);
  if (rel.startsWith("..") || isAbsolute(rel))
    throw new Error(`Demo script path leaves the project: ${file}`);
  return full;
}

/** Streams text in small pieces at a readable pace (about `ms` for the whole text). */
async function* stream(
  text: string,
  ms: number,
  signal: AbortSignal,
  reasoning = false,
): AsyncGenerator<ProviderOutput> {
  const pieces = text.match(/\S+\s*|\s+/g) ?? [text];
  const each = Math.max(8, Math.round(ms / pieces.length));
  for (const piece of pieces) {
    if (signal.aborted) return;
    yield reasoning
      ? { kind: "delta", text: piece, reasoning: true }
      : { kind: "delta", text: piece };
    await sleep(each, signal);
  }
}

export function demoProvider(
  base: Pick<ProviderAdapter, "id" | "name" | "capabilities">,
  script: DemoScript,
): ProviderAdapter {
  let toolId = 0;
  return {
    id: base.id,
    name: base.name,
    capabilities: { ...base.capabilities, approvals: "per-tool" },
    detect: async () => ({
      ok: true,
      installed: true,
      version: "demo",
      signedIn: true,
      detail: null,
      fix: null,
    }),
    listModels: async () => script.models?.[base.id] ?? [{ id: "default", label: "Default" }],
    fork: async ({ sessionId, turnRef }) => `${sessionId}-fork-${turnRef}`,
    async *runTurn(input: TurnInput): AsyncGenerator<ProviderOutput> {
      const models = script.models?.[base.id];
      yield {
        kind: "session",
        sessionId: input.sessionId ?? `demo-${base.id}-${Date.now()}`,
        model: input.model ?? models?.[0]?.id ?? "default",
      };
      const prompt = input.prompt.toLowerCase();
      const turn = script.turns.find(
        (t) => (!t.provider || t.provider === base.id) && prompt.includes(t.match.toLowerCase()),
      );
      const steps: DemoStep[] = turn?.steps ?? [{ say: "Done.", ms: 300 }];
      const started = Date.now();
      const said: string[] = [];

      for (const step of steps) {
        if (input.signal.aborted) return;
        if ("think" in step) {
          yield* stream(step.think, step.ms ?? 1200, input.signal, true);
          yield { kind: "event", body: { type: "reasoning.text", text: step.think } };
        } else if ("read" in step) {
          const id = `demo-${++toolId}`;
          const file = inProject(input.cwd, step.read);
          yield {
            kind: "event",
            body: { type: "tool.call", toolUseId: id, name: "Read", input: { file_path: file } },
          };
          await sleep(step.ms ?? 500, input.signal);
          const content = existsSync(file) ? readFileSync(file, "utf8") : "";
          yield {
            kind: "event",
            body: { type: "tool.result", toolUseId: id, isError: false, content },
          };
        } else if ("bash" in step) {
          const id = `demo-${++toolId}`;
          const cmd = { command: step.bash };
          const { decision } = await input.requestApproval(
            { toolName: "Bash", input: cmd, kind: "command" },
            input.signal,
          );
          yield {
            kind: "event",
            body: { type: "tool.call", toolUseId: id, name: "Bash", input: cmd },
          };
          await sleep(step.ms ?? 800, input.signal);
          yield {
            kind: "event",
            body: {
              type: "tool.result",
              toolUseId: id,
              isError: decision === "deny",
              content: decision === "allow" ? (step.output ?? "") : "The user denied this action.",
            },
          };
        } else if ("edit" in step || "write" in step) {
          const id = `demo-${++toolId}`;
          const isEdit = "edit" in step;
          const file = inProject(input.cwd, isEdit ? step.edit.file : step.write.file);
          const toolInput = isEdit
            ? { file_path: file, old_string: step.edit.old, new_string: step.edit.new }
            : { file_path: file, content: step.write.content };
          const name = isEdit ? "Edit" : "Write";
          const { decision } = await input.requestApproval(
            { toolName: name, input: toolInput, kind: "file" },
            input.signal,
          );
          yield {
            kind: "event",
            body: { type: "tool.call", toolUseId: id, name, input: toolInput },
          };
          if (decision === "allow") {
            mkdirSync(dirname(file), { recursive: true });
            if (isEdit) {
              const before = existsSync(file) ? readFileSync(file, "utf8") : "";
              writeFileSync(
                file,
                before.includes(step.edit.old)
                  ? before.replace(step.edit.old, step.edit.new)
                  : before + step.edit.new,
              );
            } else writeFileSync(file, step.write.content);
          }
          await sleep(step.ms ?? 400, input.signal);
          yield {
            kind: "event",
            body: {
              type: "tool.result",
              toolUseId: id,
              isError: decision === "deny",
              content:
                decision === "allow"
                  ? `Updated ${relative(input.cwd, file)}`
                  : "The user denied this action.",
            },
          };
        } else if ("say" in step) {
          yield* stream(step.say, step.ms ?? 1500, input.signal);
          yield { kind: "event", body: { type: "assistant.text", text: step.say } };
          said.push(step.say);
        }
      }

      const tokens = turn?.tokens ?? 4200;
      yield {
        kind: "event",
        body: {
          type: "turn.completed",
          outcome: "success",
          costUsd: turn?.costUsd ?? 0.02,
          tokens,
          durationMs: Date.now() - started,
          turnRef: `demo-turn-${Date.now()}`,
          turnCostUsd: turn?.costUsd ?? 0.02,
          usage: {
            input: Math.round(tokens * 0.7),
            output: Math.round(tokens * 0.3),
            cacheRead: 0,
            cacheWrite: 0,
          },
          contextTokens: 18_000 + tokens,
          contextWindow: 200_000,
        },
      };
    },
  };
}
