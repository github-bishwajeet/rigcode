import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  forkSession,
  type HookInput,
  type HookJSONOutput,
  type ModelUsage,
  type PermissionMode,
  type PermissionUpdate,
  type Query,
  query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  claudeNeedsDangerousBypass,
  claudePermissionMode,
  type EventBody,
} from "@rigcode/contracts";
import { findBinary, runQuick } from "../agents/detect.js";
import { AsyncQueue } from "../agents/queue.js";
import { saveImageBlocks } from "../files.js";
import { agentGitHubNote, claudeAttribution } from "../github-app.js";
import {
  agentEnv,
  GUARD_NOTE,
  injectionHint,
  injectionWarning,
  maskSecrets,
  sensitiveTarget,
} from "../guard.js";
import { vaultFingerprint } from "../vault.js";
import { jwtExpiredAt } from "./auth.js";
import { TOKEN_SAVER_INSTRUCTIONS } from "./token-saver.js";
import type {
  ApprovalAnswer,
  ApprovalRequest,
  Detection,
  ProviderAdapter,
  ProviderOutput,
  TurnInput,
} from "./types.js";

const MAX_RESULT_CHARS = 20_000;

function stringifyToolResult(content: unknown): string {
  let text: string;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content as { type?: string; text?: string }[]) {
      if (b.type === "text" && b.text) parts.push(b.text);
      else if (b.type === "image") {
        /* saved below */
      } else if (b.type) parts.push(`[${b.type}]`);
    }
    const { markdown } = saveImageBlocks(content);
    if (markdown) parts.push(markdown);
    text = parts.join("\n");
  } else text = JSON.stringify(content ?? "");
  return text.length > MAX_RESULT_CHARS
    ? `${text.slice(0, MAX_RESULT_CHARS)}\n… (truncated)`
    : text;
}

/** The user's message: the text plus each image inline, so Claude sees the pictures. */
function userMessage(text: string, images: TurnInput["images"]): SDKUserMessage {
  const content = [
    ...images.map((image) => ({
      type: "image" as const,
      source: {
        type: "base64" as const,
        media_type: image.mediaType as "image/png",
        data: readFileSync(image.path).toString("base64"),
      },
    })),
    ...(text.trim() ? [{ type: "text" as const, text }] : []),
  ];
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
}

/** Claude's TodoWrite list as plan steps. */
function todoSteps(input: unknown) {
  const todos = (input as { todos?: unknown } | null)?.todos;
  if (!Array.isArray(todos)) return [];
  return todos.map((t: { content?: unknown; activeForm?: unknown; status?: unknown }) => ({
    text: String(t.status === "in_progress" && t.activeForm ? t.activeForm : (t.content ?? "")),
    status:
      t.status === "completed" || t.status === "in_progress"
        ? (t.status as "completed" | "in_progress")
        : ("pending" as const),
  }));
}

/**
 * Claude Code's task tools (TaskCreate, TaskUpdate…) replace TodoWrite in newer versions. They
 * work by id, so the list is rebuilt here from the calls. Kept per session, across turns.
 */
export type TaskList = {
  tasks: Map<string, { subject: string; activeForm?: string; status: PlanStatus }>;
  /** TaskCreate calls waiting for their result (which carries the new id). */
  creating: Map<string, { subject: string; activeForm?: string }>;
  /** Task tool calls whose results aren't shown. */
  quiet: Set<string>;
};
type PlanStatus = "pending" | "in_progress" | "completed";
const TASK_TOOLS = new Set(["TaskCreate", "TaskUpdate", "TaskGet", "TaskList"]);

export const newTaskList = (): TaskList => ({
  tasks: new Map(),
  creating: new Map(),
  quiet: new Set(),
});

function taskSteps(list: TaskList) {
  return [...list.tasks.values()].map((t) => ({
    text: t.status === "in_progress" && t.activeForm ? t.activeForm : t.subject,
    status: t.status,
  }));
}

function trackTask(list: TaskList, toolUseId: string, name: string, input: unknown) {
  const i = (input ?? {}) as Record<string, unknown>;
  list.quiet.add(toolUseId);
  if (name === "TaskCreate") {
    list.creating.set(toolUseId, {
      subject: String(i.subject ?? ""),
      activeForm: typeof i.activeForm === "string" ? i.activeForm : undefined,
    });
    return null;
  }
  if (name !== "TaskUpdate") return null;
  const id = String(i.taskId ?? "");
  const task = list.tasks.get(id);
  if (!task) return null;
  if (i.status === "deleted") list.tasks.delete(id);
  else {
    if (i.status === "pending" || i.status === "in_progress" || i.status === "completed")
      task.status = i.status;
    if (typeof i.subject === "string") task.subject = i.subject;
    if (typeof i.activeForm === "string") task.activeForm = i.activeForm;
  }
  return taskSteps(list);
}

function taskCreated(list: TaskList, toolUseId: string, structured: unknown, content: unknown) {
  const pending = list.creating.get(toolUseId);
  list.creating.delete(toolUseId);
  if (!pending) return null;
  const fromResult = (structured as { task?: { id?: unknown } } | undefined)?.task?.id;
  const text = typeof content === "string" ? content : JSON.stringify(content ?? "");
  const id = fromResult != null ? String(fromResult) : /#(\w+)/.exec(text)?.[1];
  if (!id) return null;
  list.tasks.set(id, { ...pending, status: "pending" });
  return taskSteps(list);
}

/** Task lists by session id, so a follow-up turn keeps updating the same list. */
const sessionTasks = new Map<string, TaskList>();

const EDIT_TOOLS = ["Edit", "MultiEdit", "Write", "NotebookEdit"];

/**
 * The "always allow in this thread" choice for a request: per site for WebFetch, all edits at
 * once, and for commands the prefix Claude Code itself suggests (like `npm test`). Exported for
 * tests.
 */
export function alwaysFor(
  toolName: string,
  toolInput: Record<string, unknown>,
  suggestions: PermissionUpdate[] = [],
): { key: string; label: string } | undefined {
  if (toolName === "WebFetch") {
    try {
      const host = new URL(String(toolInput.url)).hostname;
      return { key: `WebFetch:${host}`, label: `Always allow ${host}` };
    } catch {
      return undefined;
    }
  }
  if (EDIT_TOOLS.includes(toolName)) return { key: "edits", label: "Always allow edits" };
  if (toolName === "Bash") {
    for (const s of suggestions)
      if (s.type === "addRules" && s.behavior === "allow")
        for (const r of s.rules) {
          const prefix = r.toolName === "Bash" ? r.ruleContent?.replace(/:\*$/, "").trim() : "";
          if (prefix) return { key: `Bash:${prefix}`, label: `Always allow ${prefix}` };
        }
    return undefined;
  }
  return { key: toolName, label: `Always allow ${toolName}` };
}

/** Translates one SDK message into zero or more Rig outputs. Exported for tests. */
export function* translate(
  m: SDKMessage,
  tasks: TaskList = newTaskList(),
): Generator<ProviderOutput> {
  switch (m.type) {
    case "system":
      if (m.subtype === "init")
        yield {
          kind: "session",
          sessionId: m.session_id,
          model: m.model,
          commands: m.slash_commands,
        };
      return;
    case "stream_event": {
      if (m.parent_tool_use_id) return; // ignore sub-agent streams
      const e = m.event;
      if (e.type !== "content_block_delta") return;
      if (e.delta.type === "text_delta") yield { kind: "delta", text: e.delta.text };
      else if (e.delta.type === "thinking_delta" && e.delta.thinking)
        yield { kind: "delta", text: e.delta.thinking, reasoning: true };
      return;
    }
    case "assistant": {
      if (m.parent_tool_use_id) return;
      for (const block of m.message.content) {
        if (block.type === "thinking" && block.thinking.trim())
          yield { kind: "event", body: { type: "reasoning.text", text: block.thinking.trim() } };
        else if (block.type === "text" && block.text.trim())
          yield { kind: "event", body: { type: "assistant.text", text: block.text } };
        else if (block.type === "tool_use" && block.name === "TodoWrite")
          yield { kind: "event", body: { type: "plan.updated", steps: todoSteps(block.input) } };
        else if (block.type === "tool_use" && TASK_TOOLS.has(block.name)) {
          const steps = trackTask(tasks, block.id, block.name, block.input);
          if (steps) yield { kind: "event", body: { type: "plan.updated", steps } };
        } else if (block.type === "tool_use")
          yield {
            kind: "event",
            body: { type: "tool.call", toolUseId: block.id, name: block.name, input: block.input },
          };
      }
      return;
    }
    case "user": {
      if (m.parent_tool_use_id) return;
      const content = m.message.content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        // A created task gets its id in the result; later updates refer to it.
        if (block.type === "tool_result" && tasks.creating.has(block.tool_use_id)) {
          const steps = taskCreated(tasks, block.tool_use_id, m.tool_use_result, block.content);
          if (steps) yield { kind: "event", body: { type: "plan.updated", steps } };
          continue;
        }
        if (block.type === "tool_result" && tasks.quiet.has(block.tool_use_id)) continue;
        if (block.type === "tool_result")
          yield {
            kind: "event",
            body: {
              type: "tool.result",
              toolUseId: block.tool_use_id,
              isError: block.is_error === true,
              content: stringifyToolResult(block.content),
            },
          };
      }
      return;
    }
    case "result": {
      // modelUsage is session-cumulative (preferred); usage is main-loop / per-turn.
      let tokens = 0;
      const raw = m as SDKMessage & {
        modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number }>;
        model_usage?: Record<string, { inputTokens?: number; outputTokens?: number }>;
      };
      const models = raw.modelUsage ?? raw.model_usage;
      if (models) {
        for (const u of Object.values(models)) {
          tokens += (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
        }
      } else if (m.usage) {
        tokens = (m.usage.input_tokens ?? 0) + (m.usage.output_tokens ?? 0);
      }
      yield {
        kind: "event",
        body: {
          type: "turn.completed",
          outcome: m.subtype === "success" && !m.is_error ? "success" : "error",
          // A failed request (signed out, expired login, API error) still says "success": its
          // text is the error, which the orchestrator needs to spot a sign-in problem.
          message:
            m.subtype !== "success"
              ? m.subtype.replaceAll("_", " ")
              : m.is_error
                ? m.result?.trim().slice(0, 2_000) || "Claude Code reported an error."
                : undefined,
          costUsd: m.total_cost_usd,
          ...(tokens > 0 ? { tokens } : {}),
          durationMs: m.duration_ms,
        },
      };
      return;
    }
  }
}

/**
 * The desktop app downloads its Claude binary on first launch instead of shipping it (see
 * apps/desktop/src/runtime.ts) and passes the path here. Null when this isn't the desktop app.
 */
function managedClaudeBinary(): string | null {
  return process.env.RIG_CLAUDE_BIN || null;
}

/** The Claude binary Rig runs: the desktop app's download, or the copy inside the Agent SDK. */
export function claudeExecutable(): string | null {
  const managed = managedClaudeBinary();
  if (managed) return existsSync(managed) ? managed : null;
  return sdkClaudeBinary();
}

/** The Claude binary shipped inside the Agent SDK (works even when `claude` isn't installed). */
function sdkClaudeBinary(): string | null {
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  // Same names the SDK itself looks for: claude.exe on Windows, a musl build on some Linuxes.
  const pkgs = process.platform === "linux" ? [base, `${base}-musl`] : [base];
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  const tryResolve = (from: string) => {
    for (const pkg of pkgs)
      try {
        const bin = join(dirname(createRequire(from).resolve(`${pkg}/package.json`)), exe);
        if (existsSync(bin)) return bin;
      } catch {}
    return null;
  };
  const fromHere = tryResolve(import.meta.url);
  if (fromHere) return fromHere;
  try {
    const sdk = realpathSync(
      dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk")),
    );
    return tryResolve(join(sdk, "sdk.mjs"));
  } catch {
    return null;
  }
}

const THIRD_PARTY_ENV = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

const BEDROCK_KEY_FIX =
  "Generate a new Amazon Bedrock API key and set AWS_BEARER_TOKEN_BEDROCK in ~/.claude/settings.json";

const BEDROCK_TOKEN_UPDATE = {
  label: "Bedrock API key",
  envKey: "AWS_BEARER_TOKEN_BEDROCK",
} as const;

type ClaudeAuthStatus = {
  loggedIn?: boolean;
  authMethod?: string;
  apiProvider?: string;
  loginExpiresAt?: string | null;
};

function claudeSettingsPath(): string {
  return join(homedir(), ".claude", "settings.json");
}

/** Env from process + ~/.claude/settings.json (Claude Code stores Bedrock keys there). */
function claudeSettingsEnv(): Record<string, string> {
  try {
    const raw = readFileSync(claudeSettingsPath(), "utf8");
    const env = (JSON.parse(raw) as { env?: Record<string, unknown> }).env ?? {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (typeof v === "string") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

function readClaudeSettingsFile(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(claudeSettingsPath(), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function writeClaudeSettingsEnv(env: Record<string, unknown>): void {
  const path = claudeSettingsPath();
  mkdirSync(dirname(path), { recursive: true });
  const data = readClaudeSettingsFile();
  data.env = env;
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

/**
 * Writes `key` into `~/.claude/settings.json` → `env`. Refuses when the same key is set in the
 * process environment (that would keep winning over the file).
 */
export function updateClaudeSettingsEnv(key: string, value: string): void {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("Token can't be empty.");
  if (process.env[key]?.trim())
    throw new Error(
      `${key} is set in the environment, which overrides ~/.claude/settings.json. Unset it there first, then try again.`,
    );
  const data = readClaudeSettingsFile();
  const prev =
    data.env && typeof data.env === "object" && !Array.isArray(data.env)
      ? { ...(data.env as Record<string, unknown>) }
      : {};
  prev[key] = trimmed;
  writeClaudeSettingsEnv(prev);
}

/**
 * Probes a Bedrock bearer token, then writes it to Claude settings only if auth succeeds.
 */
export async function updateClaudeBedrockToken(token: string): Promise<void> {
  const trimmed = token.trim();
  if (!trimmed) throw new Error("Token can't be empty.");
  const settings = claudeSettingsEnv();
  const region = claudeEnv(settings, "AWS_REGION") || "us-east-1";
  const model =
    claudeEnv(settings, "ANTHROPIC_DEFAULT_HAIKU_MODEL") ||
    "anthropic.claude-3-haiku-20240307-v1:0";
  const probe = await probeBedrockBearer(trimmed, region, model);
  if (probe === "expired")
    throw new Error(
      "That Bedrock API key is invalid or expired. Generate a new one and try again.",
    );
  if (probe === "unknown")
    throw new Error("Couldn't verify this key — check the network and try again.");
  updateClaudeSettingsEnv("AWS_BEARER_TOKEN_BEDROCK", trimmed);
}

/** Reads `key` from `~/.claude/settings.json` → `env` (not process env). */
export function readClaudeSettingsEnv(key: string): string | null {
  const data = readClaudeSettingsFile();
  const env =
    data.env && typeof data.env === "object" && !Array.isArray(data.env)
      ? (data.env as Record<string, unknown>)
      : {};
  const v = env[key];
  return typeof v === "string" && v.trim() ? v : null;
}

/** Removes `key` from `~/.claude/settings.json` → `env`. */
export function clearClaudeSettingsEnv(key: string): void {
  if (process.env[key]?.trim())
    throw new Error(
      `${key} is set in the environment, which overrides ~/.claude/settings.json. Unset it there first, then try again.`,
    );
  const data = readClaudeSettingsFile();
  const prev =
    data.env && typeof data.env === "object" && !Array.isArray(data.env)
      ? { ...(data.env as Record<string, unknown>) }
      : {};
  if (!(key in prev)) throw new Error(`No ${key} in ~/.claude/settings.json.`);
  delete prev[key];
  writeClaudeSettingsEnv(prev);
}

function claudeEnv(settings: Record<string, string>, key: string): string | undefined {
  const fromProc = process.env[key];
  if (fromProc) return fromProc;
  return settings[key];
}

function isOn(v: string | undefined): boolean {
  return v === "1" || v === "true";
}

function loginExpiresPast(expiresAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt) return false;
  const t = Date.parse(expiresAt);
  return Number.isFinite(t) && t <= nowMs;
}

/**
 * Checks a Bedrock bearer token without printing it: JWT `exp` first, then a short invoke.
 * `claude auth status` stays `loggedIn: true` after short-term Bedrock keys expire.
 */
async function probeBedrockBearer(
  token: string,
  region: string,
  model: string,
): Promise<"ok" | "expired" | "unknown"> {
  const jwt = jwtExpiredAt(token);
  if (jwt === true) return "expired";
  try {
    const res = await fetch(
      `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(model)}/invoke`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          anthropic_version: "bedrock-2023-05-31",
          max_tokens: 1,
          messages: [{ role: "user", content: "ping" }],
        }),
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (res.status === 401 || res.status === 403) return "expired";
    // Auth accepted; model/body errors still mean the key works.
    if (res.ok || res.status === 400 || res.status === 404 || res.status === 424) return "ok";
    return "unknown";
  } catch {
    return "unknown";
  }
}

export async function detectClaude(): Promise<Detection> {
  const base = { ok: true, installed: true, version: null, fix: null };
  const managed = managedClaudeBinary();
  if (managed && !existsSync(managed))
    return {
      ok: false,
      installed: false,
      version: null,
      signedIn: null,
      detail: "Rig is still downloading Claude. It's ready in a minute or two.",
      fix: null,
    };
  if (process.env.ANTHROPIC_API_KEY)
    return { ...base, signedIn: true, detail: "ANTHROPIC_API_KEY is set" };

  const settings = claudeSettingsEnv();
  const viaEnv = THIRD_PARTY_ENV.find((k) => isOn(claudeEnv(settings, k)));
  const onPath = findBinary(["claude"]);
  const bin = onPath ?? claudeExecutable();
  // Without a `claude` on PATH, sign in with the copy bundled inside Rig.
  const signIn = onPath || !bin ? "claude auth login" : `'${bin}' auth login`;
  if (!bin)
    return {
      ...base,
      signedIn: viaEnv ? true : null,
      detail: viaEnv
        ? `${viaEnv} is set`
        : "Could not check sign-in. Sign in with the command below, or set ANTHROPIC_API_KEY.",
      fix: viaEnv ? null : "claude auth login",
    };

  const r = await runQuick(bin, ["auth", "status"], 15_000);
  const combined = `${r.stdout}\n${r.stderr}`;
  let status: ClaudeAuthStatus | null = null;
  try {
    status = JSON.parse(r.stdout) as ClaudeAuthStatus;
  } catch {
    status = null;
  }

  if (status && loginExpiresPast(status.loginExpiresAt))
    return {
      ...base,
      ok: false,
      signedIn: false,
      detail: "Login expired — sign in again",
      fix: signIn,
    };

  const bedrock =
    status?.apiProvider === "bedrock" ||
    isOn(claudeEnv(settings, "CLAUDE_CODE_USE_BEDROCK")) ||
    Boolean(claudeEnv(settings, "AWS_BEARER_TOKEN_BEDROCK"));

  if (bedrock) {
    const token = claudeEnv(settings, "AWS_BEARER_TOKEN_BEDROCK");
    const region = claudeEnv(settings, "AWS_REGION") || "us-east-1";
    const model =
      claudeEnv(settings, "ANTHROPIC_DEFAULT_HAIKU_MODEL") ||
      "anthropic.claude-3-haiku-20240307-v1:0";
    // Bearer keys live in settings (or the env); Manage can refresh them when not env-only.
    const tokenUpdate = process.env.AWS_BEARER_TOKEN_BEDROCK?.trim() ? null : BEDROCK_TOKEN_UPDATE;
    if (token) {
      const probe = await probeBedrockBearer(token, region, model);
      if (probe === "expired")
        return {
          ...base,
          ok: false,
          signedIn: false,
          detail: "Bedrock API key expired",
          fix: BEDROCK_KEY_FIX,
          tokenUpdate,
        };
      if (probe === "ok")
        return {
          ...base,
          signedIn: true,
          detail: "Signed in (bedrock)",
          tokenUpdate,
        };
      // Network blip: don't claim Ready for an expiring bearer key we couldn't check.
      return {
        ...base,
        ok: false,
        signedIn: null,
        detail: "Could not verify Bedrock API key — check the network, or regenerate it",
        fix: BEDROCK_KEY_FIX,
        tokenUpdate,
      };
    }
    // Bedrock via the AWS credential chain (no bearer token in settings).
    if (status?.loggedIn)
      return {
        ...base,
        signedIn: true,
        detail: "Signed in (bedrock)",
        // Still offer Manage so they can switch to a bearer key if they want.
        tokenUpdate,
      };
    return {
      ...base,
      ok: false,
      signedIn: false,
      detail: "Bedrock is enabled but no API key is set",
      fix: BEDROCK_KEY_FIX,
      tokenUpdate,
    };
  }

  if (status?.loggedIn)
    return {
      ...base,
      signedIn: true,
      detail: `Signed in (${status.apiProvider ?? status.authMethod ?? "claude"})`,
    };

  if (viaEnv && !bedrock) return { ...base, signedIn: true, detail: `${viaEnv} is set` };

  if (!status) {
    if (/expired|invalid.?token|not.?logged|unauthori[sz]ed/i.test(combined))
      return {
        ...base,
        ok: false,
        signedIn: false,
        detail: "Login expired — sign in again",
        fix: signIn,
      };
    return {
      ...base,
      signedIn: viaEnv ? true : null,
      detail: viaEnv ? `${viaEnv} is set` : "Could not read `claude auth status` output",
    };
  }

  return {
    ...base,
    ok: false,
    signedIn: false,
    detail: /expired|invalid.?token/i.test(combined)
      ? "Login expired — sign in again"
      : "Not signed in",
    fix: signIn,
  };
}

/** Running totals Claude Code reports for a process: cost and tokens by kind. */
type Totals = {
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};
const ZERO: Totals = { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Sums the per-model running totals (subagents and helper models included). Exported for tests. */
export function sumModelUsage(
  cost: number,
  models: Record<string, Partial<ModelUsage>> | undefined,
): Totals & { window: number } {
  const t = { ...ZERO, cost, window: 0 };
  for (const u of Object.values(models ?? {})) {
    t.input += u.inputTokens ?? 0;
    t.output += u.outputTokens ?? 0;
    t.cacheRead += u.cacheReadInputTokens ?? 0;
    t.cacheWrite += u.cacheCreationInputTokens ?? 0;
    t.window = Math.max(t.window, u.contextWindow ?? 0);
  }
  return t;
}

/**
 * This turn's share of the running totals. A lower total means the counter restarted (a
 * /clear): everything since is this turn's. Exported for tests.
 */
export function turnShare(before: Totals, now: Totals) {
  const reset = now.cost < before.cost - 1e-9;
  const d = (k: keyof Totals) => Math.max(0, reset ? now[k] : now[k] - before[k]);
  return {
    turnCostUsd: Math.round(d("cost") * 1e6) / 1e6,
    usage: {
      input: d("input"),
      output: d("output"),
      cacheRead: d("cacheRead"),
      cacheWrite: d("cacheWrite"),
    },
  };
}

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms).unref?.()),
  ]);

/** How long an idle Claude process stays open for the next message in its thread. */
const IDLE_CLOSE_MS = 10 * 60_000;
/** Open processes at most (each holds a few hundred MB); the least recently used closes first. */
const MAX_OPEN = 6;

type Turn = {
  requestApproval: TurnInput["requestApproval"];
};

/**
 * Masks keys in a tool's output before Claude sees it, and warns Claude when the output tries to
 * give it orders.
 */
export function guardResult(input: HookInput): HookJSONOutput {
  if (input.hook_event_name !== "PostToolUse") return {};
  const masked = maskSecrets(input.tool_response);
  const text = typeof masked === "string" ? masked : JSON.stringify(masked ?? "");
  const hint = injectionHint(text);
  if (masked === input.tool_response && !hint) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      ...(masked !== input.tool_response ? { updatedToolOutput: masked } : {}),
      ...(hint ? { additionalContext: injectionWarning(hint) } : {}),
    },
  };
}

/**
 * One Claude Code process kept open for a thread. Starting Claude Code (config, plugins, MCP
 * servers) and resuming the transcript takes seconds; a terminal session pays that once, and so
 * does this: later messages go into the same process, like typing the next prompt in the CLI.
 */
class ClaudeSession {
  readonly input = new AsyncQueue<SDKUserMessage>();
  readonly q: Query;
  private readonly it: AsyncIterator<SDKMessage>;
  /** Messages from Claude Code, read as they come, also between turns. */
  private inbox: SDKMessage[] = [];
  private wake: (() => void) | null = null;
  private ended: { error?: unknown } | null = null;
  private pumping = false;
  /** Background tasks Claude Code is running: id → type (local_agent, local_bash…). */
  readonly background = new Map<string, string>();
  /** A reply Claude Code started on its own between turns (to background work that finished). */
  private extraOpen = false;
  /** Results of those replies: not the answer to the next message. */
  readonly extraResults = new WeakSet<SDKMessage>();
  sessionId: string | null;
  tasks: TaskList;
  turn: Turn | null = null;
  /** Running totals after the last turn; null when a resumed session's starting point is unknown. */
  totals: Totals | null = null;
  baselined = false;
  /** Claude plan (pro, max…) or null for an API key; undefined until known. */
  plan: string | null | undefined = undefined;
  /** Last top-level assistant message of the turn, where a branch would fork. */
  lastRef: string | null = null;
  /** Conversation size at the last request: everything sent plus what came back. */
  context = 0;
  closed = false;
  lastUsed = Date.now();
  private timer: NodeJS.Timeout | undefined;
  readonly stderr: string[] = [];
  readonly resumed: boolean;
  /** The vault secrets this process was started with (its environment can't change later). */
  readonly secrets: string;

  constructor(
    readonly key: string,
    readonly cwd: string,
    readonly bypass: boolean,
    public model: string | null,
    public mode: PermissionMode,
    resume: string | null,
    readonly saveTokens: boolean,
    start: typeof query,
    private onClose: (s: ClaudeSession) => void,
    private onFollowUp: (sessionId: string) => void = () => {},
    private onBackground: (sessionId: string, tasks: number) => void = () => {},
  ) {
    this.resumed = resume !== null;
    this.secrets = vaultFingerprint(cwd);
    this.sessionId = resume;
    this.tasks = (resume && sessionTasks.get(resume)) || newTaskList();
    this.q = start({
      prompt: this.input,
      options: {
        cwd,
        pathToClaudeCodeExecutable: claudeExecutable() ?? undefined,
        resume: resume ?? undefined,
        model: model ?? undefined,
        includePartialMessages: true,
        // Turns on Claude Code's task tools, which Rig shows as the plan above the composer.
        env: agentEnv(process.env, { CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" }, cwd),
        permissionMode: mode,
        ...(bypass ? { allowDangerouslySkipPermissions: true as const } : {}),
        systemPrompt: (() => {
          const append = [
            saveTokens ? TOKEN_SAVER_INSTRUCTIONS : "",
            agentGitHubNote(false),
            GUARD_NOTE,
          ]
            .filter(Boolean)
            .join("\n\n");
          return { type: "preset" as const, preset: "claude_code" as const, append };
        })(),
        ...(claudeAttribution() ? { settings: { attribution: claudeAttribution() } } : {}),
        stderr: (d) => {
          this.stderr.push(d);
          if (this.stderr.length > 50) this.stderr.shift();
        },
        hooks: {
          // Runs in every mode, even when Claude Code wouldn't ask (reads, bypass).
          PreToolUse: [{ hooks: [(input, _id, { signal }) => this.guardTool(input, signal)] }],
          PostToolUse: [{ hooks: [async (input) => guardResult(input)] }],
        },
        canUseTool: async (toolName, toolInput, { signal, suggestions }) => {
          // Searching the web only reads; Claude Code asks anyway, which gets tiring fast.
          if (toolName === "WebSearch") return { behavior: "allow", updatedInput: toolInput };
          const turn = this.turn;
          if (!turn) return { behavior: "deny", message: "No turn is running." };
          const always = alwaysFor(toolName, toolInput, suggestions);
          const { decision }: ApprovalAnswer = await turn.requestApproval(
            { toolName, input: toolInput, always } satisfies ApprovalRequest,
            signal,
          );
          return decision === "allow"
            ? { behavior: "allow", updatedInput: toolInput }
            : { behavior: "deny", message: "The user denied this action." };
        },
      },
    });
    this.it = this.q[Symbol.asyncIterator]();
  }

  /**
   * Reaching Rig's private files or saved sign-ins always asks the person, whatever the mode:
   * the agent may have been talked into it by something it read.
   */
  async guardTool(input: HookInput, signal: AbortSignal): Promise<HookJSONOutput> {
    if (input.hook_event_name !== "PreToolUse") return {};
    const target = sensitiveTarget(input.tool_input, input.cwd || this.cwd);
    if (!target) return {};
    const turn = this.turn;
    const answer = turn
      ? await turn.requestApproval(
          { toolName: input.tool_name, input: input.tool_input, sensitive: target },
          signal,
        )
      : null;
    const allow = answer?.decision === "allow";
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: allow ? "allow" : "deny",
        permissionDecisionReason: allow
          ? "The user allowed this."
          : `Rig blocked this: it reaches ${target}. The user didn't allow it.`,
      },
    };
  }

  /** Reads Claude Code's output all the time, so nothing it says between turns is lost. */
  private pump() {
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      try {
        for (;;) {
          const r = await this.it.next();
          if (r.done) break;
          this.note(r.value);
          this.inbox.push(r.value);
          this.wake?.();
        }
        this.ended = {};
      } catch (error) {
        this.ended = { error };
      }
      // The process is gone (it ended, crashed or was killed), and its background work with it.
      this.dropBackground();
      this.wake?.();
    })();
  }

  async next(): Promise<IteratorResult<SDKMessage>> {
    this.pump();
    for (;;) {
      const m = this.inbox.shift();
      if (m) return { done: false, value: m };
      if (this.ended) {
        if (this.ended.error) throw this.ended.error;
        return { done: true, value: undefined };
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
    }
  }

  /** What arrived between turns. */
  drain(): SDKMessage[] {
    return this.inbox.splice(0);
  }

  private note(m: SDKMessage) {
    if (m.type === "system") {
      const before = this.background.size;
      this.noteBackground(m);
      if (this.sessionId && this.background.size !== before)
        this.onBackground(this.sessionId, this.background.size);
      return;
    }
    // Claude Code answering finished background work on its own, with no turn running.
    if (m.type === "result") {
      if (this.extraOpen) this.extraResults.add(m);
      this.extraOpen = false;
    } else if (
      !this.turn &&
      !this.extraOpen &&
      (m.type === "assistant" || m.type === "stream_event" || m.type === "user")
    ) {
      this.extraOpen = true;
      if (this.sessionId) this.onFollowUp(this.sessionId);
    }
  }

  private dropBackground() {
    if (!this.background.size) return;
    this.background.clear();
    if (this.sessionId) this.onBackground(this.sessionId, 0);
  }

  /** Keeps `background` up to date from Claude Code's task messages. */
  private noteBackground(m: Extract<SDKMessage, { type: "system" }>) {
    if (m.subtype === "background_tasks_changed") {
      this.background.clear();
      for (const t of m.tasks) if (!t.ambient) this.background.set(t.task_id, t.task_type);
    } else if (m.subtype === "task_started" && m.is_backgrounded)
      this.background.set(
        m.task_id,
        m.task_type ?? (m.subagent_type ? "local_agent" : "local_bash"),
      );
    else if (m.subtype === "task_notification") this.background.delete(m.task_id);
  }

  /**
   * Where the running totals start. A resumed session's first result already includes every
   * earlier turn, so ask Claude Code for the total before the first message. Also learns
   * whether a Claude plan covers the usage.
   */
  async baseline() {
    if (this.baselined) return;
    this.baselined = true;
    try {
      const u = await withTimeout(
        this.q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        // The reply waits for Claude Code to start anyway; this answers once it has.
        15_000,
      );
      this.plan = u.subscription_type ?? null;
      this.totals = sumModelUsage(u.session.total_cost_usd ?? 0, u.session.model_usage);
    } catch {
      this.totals = this.resumed ? null : { ...ZERO };
    }
  }

  /** Remembers what a turn needs for its usage line and branch point. */
  watch(m: SDKMessage) {
    if (m.type !== "assistant" || m.parent_tool_use_id) return;
    this.lastRef = m.uuid;
    const u = m.message.usage;
    if (u)
      this.context =
        (u.input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0) +
        (u.output_tokens ?? 0);
  }

  /** This turn's own cost, tokens and context size, from the result's running totals. */
  finish(m: SDKResultMessage): Partial<Extract<EventBody, { type: "turn.completed" }>> {
    const now = sumModelUsage(m.total_cost_usd ?? 0, m.modelUsage);
    const extra: Partial<Extract<EventBody, { type: "turn.completed" }>> = {};
    if (this.totals) Object.assign(extra, turnShare(this.totals, now));
    else if (m.usage)
      // Starting point unknown: the main loop's own per-turn count, without a cost.
      extra.usage = {
        input: m.usage.input_tokens ?? 0,
        output: m.usage.output_tokens ?? 0,
        cacheRead: m.usage.cache_read_input_tokens ?? 0,
        cacheWrite: m.usage.cache_creation_input_tokens ?? 0,
      };
    this.totals = now;
    if (this.context) extra.contextTokens = this.context;
    if (now.window) extra.contextWindow = now.window;
    if (this.plan !== undefined) extra.billing = this.plan ? "subscription" : "api";
    if (this.lastRef && m.subtype === "success") extra.turnRef = this.lastRef;
    this.lastRef = null;
    return extra;
  }

  /** Close after a while without messages. */
  idle() {
    this.lastUsed = Date.now();
    clearTimeout(this.timer);
    // Background work (a dev server Claude started) keeps it open.
    this.timer = setTimeout(
      () => (this.background.size ? this.idle() : this.close()),
      IDLE_CLOSE_MS,
    );
    this.timer.unref?.();
  }

  busy() {
    clearTimeout(this.timer);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    // Claude Code's background work ends with its process.
    this.dropBackground();
    this.input.end();
    try {
      this.q.close();
    } catch {
      /* already gone */
    }
    this.onClose(this);
  }
}

/** What Claude Code says when asked to resume a session it no longer has. */
const MISSING_SESSION = /no conversation found|session (id )?.{0,80}not found/i;

class MissingSessionError extends Error {}

function isMissingSession(err: unknown): boolean {
  return (
    err instanceof MissingSessionError ||
    (err instanceof Error && MISSING_SESSION.test(err.message))
  );
}

/** Claude processes by Rig thread (keyed by Claude session id once known). Exported for tests. */
export class ClaudeSessions {
  private open = new Map<string, ClaudeSession>();
  private nextKey = 0;
  private followUps = new Set<(sessionId: string) => void>();
  private backgrounds = new Set<(sessionId: string, tasks: number) => void>();

  /** Tells the listener how many background tasks a session is running, when that changes. */
  onBackground(listener: (sessionId: string, tasks: number) => void) {
    this.backgrounds.add(listener);
  }

  /** Tells the listener when Claude Code starts a reply on its own (to finished background work). */
  onFollowUp(listener: (sessionId: string) => void) {
    this.followUps.add(listener);
  }

  constructor(private start: typeof query = query) {}

  get size() {
    return this.open.size;
  }

  private take(input: TurnInput): ClaudeSession {
    const bypass = claudeNeedsDangerousBypass(input.mode);
    const mode = claudePermissionMode(input.mode);
    const reuse = input.sessionId ? this.open.get(input.sessionId) : undefined;
    const saveTokens = input.saveTokens === true;
    if (
      reuse &&
      !reuse.closed &&
      !reuse.turn &&
      reuse.cwd === input.cwd &&
      reuse.bypass === bypass &&
      reuse.saveTokens === saveTokens &&
      // A secret saved or changed since it started: a new process, so the agent gets it.
      reuse.secrets === vaultFingerprint(input.cwd)
    )
      return reuse;
    reuse?.close();
    while (this.open.size >= MAX_OPEN) {
      const idle = [...this.open.values()]
        .filter((s) => !s.turn)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!idle) break;
      idle.close();
    }
    const key = input.sessionId ?? `new-${++this.nextKey}`;
    const s = new ClaudeSession(
      key,
      input.cwd,
      bypass,
      input.model,
      mode,
      input.sessionId,
      saveTokens,
      this.start,
      (closed) => {
        for (const [k, v] of this.open) if (v === closed) this.open.delete(k);
      },
      (id) => {
        for (const l of this.followUps) l(id);
      },
      (id, tasks) => {
        for (const l of this.backgrounds) l(id, tasks);
      },
    );
    this.open.set(key, s);
    return s;
  }

  /**
   * Claude Code deletes old transcripts (after 30 days by default), and a session can be gone
   * for other reasons too. Resuming one fails before anything starts: start a new session
   * instead of failing every message in the thread from now on.
   */
  async *runTurn(input: TurnInput): AsyncGenerator<ProviderOutput> {
    let sawSession = false;
    try {
      for await (const out of this.runOnce(input)) {
        if (out.kind === "session") sawSession = true;
        yield out;
      }
    } catch (err) {
      if (!input.sessionId || sawSession || input.signal.aborted || !isMissingSession(err))
        throw err;
      yield {
        kind: "event",
        body: {
          type: "notice",
          level: "warning",
          text: "The previous Claude Code session couldn't be found (Claude Code removes old conversations), so this message starts a new one. Earlier context isn't available to Claude.",
        },
      };
      yield* this.runOnce({ ...input, sessionId: null });
    }
  }

  private async *runOnce(input: TurnInput): AsyncGenerator<ProviderOutput> {
    // A reply Claude Code started by itself: read it from the process that's writing it.
    const open = input.sessionId ? this.open.get(input.sessionId) : undefined;
    if (input.followUp && (!open || open.closed || open.turn)) {
      yield { kind: "event", body: { type: "turn.completed", outcome: "success" } };
      return;
    }
    const s = input.followUp && open ? open : this.take(input);
    s.busy();
    s.turn = { requestApproval: input.requestApproval };
    // Stop ends the turn right away, whether or not the closing process says anything more.
    let stopped: () => void = () => {};
    const aborted = new Promise<IteratorResult<SDKMessage>>((resolve) => {
      stopped = () => resolve({ done: true, value: undefined });
    });
    const stop = () => {
      s.close();
      stopped();
    };
    if (input.signal.aborted) stop();
    input.signal.addEventListener("abort", stop, { once: true });
    let finished = false;
    let sawInit = false;
    try {
      // Settings the user changed since the last message, applied to the open process.
      const mode = claudePermissionMode(input.mode);
      if (mode !== s.mode) {
        await s.q.setPermissionMode(mode);
        s.mode = mode;
      }
      if (input.model !== s.model) {
        await s.q.setModel(input.model ?? undefined);
        s.model = input.model;
      }
      await s.baseline();
      if (!input.followUp) {
        // What Claude Code said between turns comes first.
        for (const m of s.drain()) {
          s.watch(m);
          if (m.type !== "result") yield* translate(m, s.tasks);
        }
        s.input.push(userMessage(input.prompt, input.images));
      }
      for (;;) {
        const r = await Promise.race([s.next(), aborted]);
        if (r.done) {
          if (input.signal.aborted) return;
          throw new Error("Claude Code exited before finishing the reply.");
        }
        const m = r.value;
        if (m.type === "system" && m.subtype === "init") {
          sawInit = true;
          s.tasks = sessionTasks.get(m.session_id) ?? s.tasks;
          sessionTasks.set(m.session_id, s.tasks);
          if (s.sessionId !== m.session_id || s.key !== m.session_id) {
            for (const [k, v] of this.open) if (v === s) this.open.delete(k);
            this.open.set(m.session_id, s);
          }
          s.sessionId = m.session_id;
        }
        s.watch(m);
        // Resuming a session that's gone can come back as an error result before any init.
        if (
          m.type === "result" &&
          s.resumed &&
          !sawInit &&
          m.is_error &&
          m.subtype === "success" &&
          MISSING_SESSION.test(m.result ?? "")
        )
          throw new MissingSessionError(m.result);
        // A reply Claude Code started by itself before this message (shown, but not the answer).
        if (m.type === "result" && !input.followUp && s.extraResults.has(m)) continue;
        if (m.type === "result") {
          const extra = s.finish(m);
          for (const out of translate(m, s.tasks))
            yield out.kind === "event" && out.body.type === "turn.completed"
              ? { ...out, body: { ...out.body, ...extra } }
              : out;
          finished = true;
          return;
        }
        yield* translate(m, s.tasks);
      }
    } catch (err) {
      s.close();
      if (input.signal.aborted) return; // orchestrator records the interruption
      if (err instanceof MissingSessionError) throw err;
      const detail = s.stderr.join("").trim().split("\n").slice(-5).join("\n");
      const message = err instanceof Error ? err.message : String(err);
      const raw = detail ? `${message}\n${detail}` : message;
      if (
        /not.?logged.?in|authentication|unauthori[sz]ed|\b401\b|invalid.?api.?key|expired|oauth/i.test(
          raw,
        )
      ) {
        throw new Error(
          `Claude is not signed in (or its login expired). Run \`claude auth login\` in Terminal, then try again.\n\n${raw}`,
        );
      }
      throw new Error(raw);
    } finally {
      input.signal.removeEventListener("abort", stop);
      s.turn = null;
      // A turn that didn't reach its result (stopped, or the consumer let go) leaves the process
      // mid-reply; don't hand that to the next message.
      if (finished && !s.closed) s.idle();
      else s.close();
    }
  }

  closeAll() {
    for (const s of [...this.open.values()]) s.close();
  }
}

const claudeSessions = new ClaudeSessions();

export const claudeProvider: ProviderAdapter = {
  id: "claude",
  name: "Claude Code",
  capabilities: { approvals: "per-tool", resume: true },
  detect: detectClaude,
  // Aliases resolve to the latest model of each family, also on Bedrock and Vertex.
  listModels: async () => [
    { id: "opus", label: "Opus" },
    { id: "sonnet", label: "Sonnet" },
    { id: "haiku", label: "Haiku" },
  ],
  runTurn: (input: TurnInput) => claudeSessions.runTurn(input),
  onFollowUp: (listener) => claudeSessions.onFollowUp(listener),
  onBackground: (listener) => claudeSessions.onBackground(listener),
  // Claude Code copies the transcript up to that message into a new session.
  fork: async ({ cwd, sessionId, turnRef }) =>
    (await forkSession(sessionId, { dir: cwd, upToMessageId: turnRef })).sessionId,
  shutdown: async () => claudeSessions.closeAll(),
};
