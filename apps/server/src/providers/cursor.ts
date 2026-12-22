/**
 * Cursor adapter: one `cursor-agent -p --output-format stream-json` process per turn.
 * Cursor's headless mode can't ask before each action. Ask first and Auto-approve edits run
 * read-only (`--mode ask`); Auto-approve and Full access use `--force`. Tested against 2026.01.28.
 */
import type { EventBody, ModelOption } from "@rigcode/contracts";
import { cursorCliAutoEditsNotice, cursorCliUsesForce } from "@rigcode/contracts";
import { findBinary, runQuick } from "../agents/detect.js";
import { AgentProcess } from "../agents/process.js";
import { AsyncQueue } from "../agents/queue.js";
import { importImageFile, saveImages } from "../files.js";
import { isAuthFailure } from "./auth.js";
import { cliDetector } from "./registry.js";
import {
  type Detection,
  type ProviderAdapter,
  type ProviderOutput,
  promptWithImagePaths,
  type TurnInput,
} from "./types.js";

/** What cursor-agent says when `--resume` names a chat it doesn't have. */
const CHAT_GONE =
  /(chat|session|conversation)\b.{0,80}\b(not found|doesn'?t exist|does not exist|no longer exists)|no (such )?(chat|session|conversation)|unknown (chat|session)/i;

const MAX_OUTPUT_CHARS = 20_000;
const BINARIES = ["cursor-agent"];
const SIGN_IN = "cursor-agent login";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
const str = (v: unknown) => (typeof v === "string" ? v : "");
const truncate = (s: string) =>
  s.length > MAX_OUTPUT_CHARS ? `${s.slice(0, MAX_OUTPUT_CHARS)}\n… (truncated)` : s;
const ev = (body: EventBody): ProviderOutput => ({ kind: "event", body });

/** `{ shellToolCall: {...} }` (documented) or `{ tool: { case, value } }` (protobuf JSON). */
export function unwrapTool(toolCall: unknown): { kind: string; args: Json; result: Json } {
  const tc = obj(toolCall);
  const pb = obj(tc.tool);
  if (typeof pb.case === "string") {
    const v = obj(pb.value);
    return { kind: pb.case, args: obj(v.args), result: obj(v.result) };
  }
  const key = Object.keys(tc).find((k) => k.endsWith("ToolCall") || k === "function");
  const v = obj(key ? tc[key] : undefined);
  if (key === "function")
    return { kind: str(v.name) || "function", args: parseArgs(v.arguments), result: {} };
  return { kind: key ?? "unknown", args: obj(v.args), result: obj(v.result) };
}

const parseArgs = (a: unknown): Json => {
  if (typeof a !== "string") return obj(a);
  try {
    return obj(JSON.parse(a));
  } catch {
    return { arguments: a };
  }
};

export function cursorToolCard(kind: string, args: Json): { name: string; input: Json } {
  const path = str(args.path) || str(args.filePath) || str(args.targetFile);
  switch (kind) {
    case "shellToolCall":
      return { name: "Bash", input: { command: str(args.command) } };
    case "readToolCall":
      return { name: "Read", input: { file_path: path } };
    case "writeToolCall":
      return {
        name: "Write",
        input: { file_path: path, content: str(args.fileText) || str(args.contents) },
      };
    case "editToolCall":
      return typeof args.oldString === "string" || typeof args.old_string === "string"
        ? {
            name: "Edit",
            input: {
              file_path: path,
              old_string: str(args.oldString) || str(args.old_string),
              new_string: str(args.newString) || str(args.new_string),
            },
          }
        : { name: "Edit", input: { file_path: path, ...args } };
    case "deleteToolCall":
      return { name: "Delete", input: { file_path: path } };
    case "grepToolCall":
      return { name: "Grep", input: { pattern: str(args.pattern) || str(args.query) } };
    case "globToolCall":
      return { name: "Glob", input: { pattern: str(args.globPattern) || str(args.pattern) } };
    case "lsToolCall":
      return { name: "LS", input: { file_path: path } };
    case "semSearchToolCall":
      return { name: "Search", input: { pattern: str(args.query) } };
    case "webSearchToolCall":
      return { name: "WebSearch", input: { query: str(args.searchTerm) || str(args.query) } };
    case "fetchToolCall":
      return { name: "WebFetch", input: { url: str(args.url) } };
    case "mcpToolCall":
      return {
        name: str(args.toolName) || str(args.name) || "MCP",
        input: obj(args.args ?? args.arguments ?? args),
      };
    default:
      return { name: kind.replace(/ToolCall$/, "") || "Tool", input: args };
  }
}

const MEDIA_PATH_RE = /\.(?:png|jpe?g|gif|webp|svg)$/i;

/** Pull image paths / base64 out of a Cursor tool result so the UI can preview them. */
function mediaMarkdownFromResult(result: Json, input: Json): string {
  const s = obj(result.success ?? result);
  const paths = [
    str(input.file_path),
    str(input.path),
    str(input.filePath),
    str(s.path),
    str(s.filePath),
    str(s.file_path),
  ].filter((p) => p && MEDIA_PATH_RE.test(p));

  const lines: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (seen.has(p)) continue;
    seen.add(p);
    const ref = importImageFile(p);
    if (ref) lines.push(`![${ref.name}](/__rig/attachments/${ref.id})`);
    else lines.push(`![${p.split("/").pop() || "image"}](${p})`);
  }

  // generateImage / Read sometimes embed base64 directly.
  const data = str(s.imageData) || str(s.data);
  const mediaType = str(s.mediaType) || str(s.media_type) || "image/png";
  if (data && data.length > 64 && !data.includes(" ") && mediaType.startsWith("image/")) {
    try {
      const { refs } = saveImages([
        {
          name: str(s.path).split("/").pop() || `cursor.${mediaType.split("/")[1] || "png"}`,
          mediaType: mediaType as
            | "image/png"
            | "image/jpeg"
            | "image/gif"
            | "image/webp"
            | "image/svg+xml",
          data,
        },
      ]);
      for (const r of refs) lines.push(`![${r.name}](/__rig/attachments/${r.id})`);
    } catch {
      /* ignore bad payloads */
    }
  }
  return lines.join("\n");
}

function resultText(result: Json, input: Json = {}): { isError: boolean; content: string } {
  if (result.error || result.failure) {
    const e = obj(result.error ?? result.failure);
    return {
      isError: true,
      content: truncate(str(e.message) || str(e.error) || JSON.stringify(e)),
    };
  }
  if (result.rejected) return { isError: true, content: "Rejected." };
  const s = obj(result.success ?? result);
  const shell = [str(s.stdout), str(s.stderr)].filter(Boolean).join("\n");
  const exit = typeof s.exitCode === "number" ? s.exitCode : null;
  let content =
    shell ||
    str(s.content) ||
    str(s.output) ||
    str(s.message) ||
    (exit !== null
      ? `(exit code ${exit})`
      : Object.keys(s).length
        ? JSON.stringify(s).slice(0, 2000)
        : "");
  const media = mediaMarkdownFromResult(result, input);
  if (media) content = content ? `${media}\n${content}` : media;
  return { isError: exit !== null && exit !== 0, content: truncate(content) };
}

export type CursorTurnState = {
  thought: string;
  called: Set<string>;
  unknown: Set<string>;
  sawInit: boolean;
};
export const newCursorTurnState = (): CursorTurnState => ({
  thought: "",
  called: new Set(),
  unknown: new Set(),
  sawInit: false,
});

/** Translates one stream-json line. Returns `completed` on the final `result`. */
export function translateCursor(
  line: unknown,
  state: CursorTurnState,
  warn: (m: string) => void = () => {},
): { outputs: ProviderOutput[]; completed?: Extract<EventBody, { type: "turn.completed" }> } {
  const m = obj(line);
  const out: ProviderOutput[] = [];
  const flushThought = () => {
    if (state.thought.trim()) out.push(ev({ type: "reasoning.text", text: state.thought.trim() }));
    state.thought = "";
  };
  switch (m.type) {
    case "system":
      if (m.subtype === "init" && str(m.session_id)) {
        state.sawInit = true;
        out.push({
          kind: "session",
          sessionId: str(m.session_id),
          model: str(m.model) || "cursor",
        });
      }
      return { outputs: out };
    case "thinking":
      if (m.subtype === "delta") {
        state.thought += str(m.text);
        if (str(m.text)) out.push({ kind: "delta", text: str(m.text), reasoning: true });
      } else if (m.subtype === "completed") flushThought();
      return { outputs: out };
    case "assistant": {
      flushThought();
      const content = Array.isArray(obj(m.message).content)
        ? (obj(m.message).content as unknown[])
        : [];
      const text = content
        .map(obj)
        .filter((c) => c.type === "text")
        .map((c) => str(c.text))
        .join("");
      if (text.trim()) out.push({ kind: "delta", text }, ev({ type: "assistant.text", text }));
      return { outputs: out };
    }
    case "tool_call": {
      flushThought();
      const id = str(m.call_id);
      if (!id) return { outputs: out };
      const t = unwrapTool(m.tool_call);
      const card = cursorToolCard(t.kind, t.args);
      if (!state.called.has(id)) {
        state.called.add(id);
        out.push(ev({ type: "tool.call", toolUseId: id, name: card.name, input: card.input }));
      }
      if (m.subtype === "completed")
        out.push(ev({ type: "tool.result", toolUseId: id, ...resultText(t.result, card.input) }));
      return { outputs: out };
    }
    case "result": {
      flushThought();
      const durationMs = typeof m.duration_ms === "number" ? m.duration_ms : undefined;
      return m.is_error === true || (m.subtype && m.subtype !== "success")
        ? {
            outputs: out,
            completed: {
              type: "turn.completed",
              outcome: "error",
              message: str(m.result) || `Cursor stopped (${str(m.subtype)}).`,
              durationMs,
            },
          }
        : { outputs: out, completed: { type: "turn.completed", outcome: "success", durationMs } };
    }
    case "user":
    case "interaction_query":
    case "connection":
    case "retry":
      return { outputs: out };
    default: {
      const t = str(m.type) || "unknown";
      if (!state.unknown.has(t)) {
        state.unknown.add(t);
        warn(`Cursor message type "${t}" isn't shown by Rig yet`);
      }
      return { outputs: out };
    }
  }
}

function friendlyError(text: string): string {
  if (/not logged in|login required|authenticat|unauthori[sz]ed|401/i.test(text))
    return `Cursor is not signed in. Run \`${SIGN_IN}\` in Terminal, then try again.\n\n${text}`;
  return text;
}

export type CursorOptions = {
  /** Test hook: command + leading args (CLI detection is skipped). */
  command?: () => string | null;
  args?: string[];
  log?: (m: string) => void;
};

export function createCursorProvider(opts: CursorOptions = {}): ProviderAdapter {
  const log = opts.log ?? ((m: string) => console.log(`[rig:cursor] ${m}`));
  const detect = cliDetector({
    names: BINARIES,
    minVersion: "2026.1.28",
    install: "curl https://cursor.com/install -fsS | bash",
    upgrade: "cursor-agent update",
    signedIn: async (bin) => {
      const r = await runQuick(bin, ["status"]);
      const text = `${r.stdout}\n${r.stderr}`;
      if (/not logged in/i.test(text)) return false;
      if (/logged in/i.test(text)) return true;
      return null;
    },
    signInFix: SIGN_IN,
  });

  async function* attempt(
    input: TurnInput,
    resume: string | null,
  ): AsyncGenerator<ProviderOutput, { failed: string | null; sawInit: boolean }> {
    const command = (opts.command ?? (() => findBinary(BINARIES)))();
    if (!command)
      throw new Error(
        "Cursor is not installed. Install it with: curl https://cursor.com/install -fsS | bash",
      );
    const args = [
      ...(opts.args ?? []),
      "-p",
      "--output-format",
      "stream-json",
      "--workspace",
      input.cwd,
      ...(cursorCliUsesForce(input.mode) ? ["--force"] : ["--mode", "ask"]),
      ...(resume ? ["--resume", resume] : []),
      ...(input.model ? ["--model", input.model] : []),
      "--",
      promptWithImagePaths(input),
    ];
    const state = newCursorTurnState();
    const queue = new AsyncQueue<ProviderOutput>();
    let completion: Extract<EventBody, { type: "turn.completed" }> | null = null;
    const proc = new AgentProcess({
      command,
      args,
      cwd: input.cwd,
      // cursor-agent print mode takes the prompt as argv; an open stdin pipe
      // makes it wait forever and never emit stream-json.
      stdin: "ignore",
      onLine: (line) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return log(`Ignored non-JSON output: ${line.slice(0, 200)}`);
        }
        const r = translateCursor(parsed, state, log);
        for (const o of r.outputs) queue.push(o);
        if (r.completed) completion = r.completed;
      },
      onWarning: log,
    });
    const onAbort = () => void proc.stop(2000);
    input.signal.addEventListener("abort", onAbort, { once: true });
    void proc.exited.then(() => queue.end());
    try {
      for await (const o of queue) yield o;
      const exit = await proc.exited;
      if (input.signal.aborted) return { failed: null, sawInit: state.sawInit };
      if (completion) {
        yield ev(completion);
        return { failed: null, sawInit: state.sawInit };
      }
      const tail = proc.stderrTail();
      return {
        failed: friendlyError(
          tail || `Cursor exited (${exit.signal ?? `exit code ${exit.code}`}) without a result.`,
        ),
        sawInit: state.sawInit,
      };
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      if (proc.running) await proc.stop(1000);
    }
  }

  return {
    id: "cursor",
    name: "Cursor",
    capabilities: { approvals: "none", resume: true },

    async detect(): Promise<Detection> {
      if (opts.command)
        return {
          ok: true,
          installed: true,
          version: "test",
          signedIn: true,
          detail: null,
          fix: null,
        };
      return detect();
    },

    async listModels(): Promise<ModelOption[]> {
      const bin = opts.command ? null : findBinary(BINARIES);
      if (!bin) return [];
      const r = await runQuick(bin, ["--list-models"], 20_000);
      if (!r.ok) return [];
      const models: ModelOption[] = [];
      for (const raw of r.stdout.split("\n")) {
        const line = raw.replace(/^[\s*•-]+/, "").trim();
        const m = line.match(/^([a-z0-9][a-z0-9.-]*[0-9-][a-z0-9.-]*)(?:\s+[-–:(]\s*(.+?)\)?)?$/i);
        if (m?.[1]) models.push({ id: m[1], label: m[2] ? `${m[2]}` : m[1] });
      }
      return models;
    },

    async *runTurn(input: TurnInput): AsyncGenerator<ProviderOutput> {
      const autoEditsNote = cursorCliAutoEditsNotice(input.mode);
      if (autoEditsNote) yield ev({ type: "notice", level: "info", text: autoEditsNote });
      const first = yield* attempt(input, input.sessionId);
      if (!first.failed) return;
      // The saved chat may be gone (deleted, other machine): retry once in a new chat.
      // Only when Cursor says the chat is gone: a network or sign-in failure must not throw
      // away the chat's context by starting over.
      if (
        input.sessionId &&
        !first.sawInit &&
        !input.signal.aborted &&
        CHAT_GONE.test(first.failed) &&
        !isAuthFailure(first.failed)
      ) {
        yield ev({
          type: "notice",
          level: "warning",
          text: "The previous Cursor chat couldn't be resumed, so this message starts a new one. Earlier context isn't available to Cursor.",
        });
        const second = yield* attempt(input, null);
        if (!second.failed) return;
        throw new Error(second.failed);
      }
      throw new Error(first.failed);
    },
  };
}

export const cursorProvider = createCursorProvider();
