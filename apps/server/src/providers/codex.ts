/**
 * Codex adapter: drives `codex app-server` (JSON-RPC over stdio, protocol v2).
 * One app-server process serves every Codex thread; messages are routed by Codex thread id.
 * Tested against codex-cli 0.177.3.
 */
import { homedir } from "node:os";
import {
  type ApprovalOption,
  codexThreadPolicy,
  type EventBody,
  type ModelOption,
} from "@rigcode/contracts";
import { findBinary } from "../agents/detect.js";
import { JsonRpcPeer, METHOD_NOT_FOUND, RpcError } from "../agents/json-rpc.js";
import { AgentProcess } from "../agents/process.js";
import { AsyncQueue } from "../agents/queue.js";
import { VERSION } from "../config.js";
import { agentGitHubNote } from "../github-app.js";
import { vaultFingerprint } from "../vault.js";
import { cliDetector } from "./registry.js";
import { TOKEN_SAVER_INSTRUCTIONS } from "./token-saver.js";
import type {
  ApprovalRequest,
  Detection,
  ProviderAdapter,
  ProviderOutput,
  TurnInput,
} from "./types.js";

const MAX_OUTPUT_CHARS = 20_000;
const INSTALL = "npm install -g @openai/codex";
const SIGN_IN = "codex login";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");
const truncate = (s: string) =>
  s.length > MAX_OUTPUT_CHARS ? `${s.slice(0, MAX_OUTPUT_CHARS)}\n… (truncated)` : s;

// ---------- Translation (pure, unit-tested) ----------

/** Per-turn state the translator needs across messages. */
export type CodexTurnState = {
  /** fileChange items by id, so approvals can show the patch. */
  items: Map<string, Json>;
  /** Last fatal error message (error notifications with willRetry=false). */
  lastError: string | null;
  /** Unknown item types already logged once. */
  unknown: Set<string>;
  /**
   * Tokens per turn id, summed from thread/tokenUsage/updated. Keyed by turn because resuming a
   * thread replays the previous turn's last update, which mustn't count again.
   */
  usage: Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>;
  context: Map<string, number>;
  window: number;
};

export const newCodexTurnState = (): CodexTurnState => ({
  items: new Map(),
  lastError: null,
  unknown: new Set(),
  usage: new Map(),
  context: new Map(),
  window: 0,
});

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** The turn's usage fields for turn.completed. */
function codexUsage(state: CodexTurnState, turnId: string) {
  const usage = state.usage.get(turnId);
  const context = state.context.get(turnId);
  return {
    ...(usage ? { usage } : {}),
    ...(context ? { contextTokens: context } : {}),
    ...(state.window ? { contextWindow: state.window } : {}),
    ...(turnId ? { turnRef: turnId } : {}),
  };
}

/** Maps a Codex item to the Rig tool call it represents (null = not a tool). */
function toolCallFor(item: Json): Extract<EventBody, { type: "tool.call" }> | null {
  const id = str(item.id);
  switch (item.type) {
    case "commandExecution":
      return {
        type: "tool.call",
        toolUseId: id,
        name: "Bash",
        input: { command: str(item.command), cwd: str(item.cwd) },
      };
    case "fileChange":
      return {
        type: "tool.call",
        toolUseId: id,
        name: "Patch",
        input: { changes: Array.isArray(item.changes) ? item.changes : [] },
      };
    case "mcpToolCall":
      return {
        type: "tool.call",
        toolUseId: id,
        name: `${str(item.server)}.${str(item.tool)}`,
        input: item.arguments ?? {},
      };
    case "dynamicToolCall":
      return {
        type: "tool.call",
        toolUseId: id,
        name: str(item.tool),
        input: item.arguments ?? {},
      };
    case "webSearch":
      return {
        type: "tool.call",
        toolUseId: id,
        name: "WebSearch",
        input: { query: str(item.query) || str(obj(item.action).query) },
      };
    case "imageView":
      return {
        type: "tool.call",
        toolUseId: id,
        name: "ViewImage",
        input: { file_path: str(item.path) },
      };
    default:
      return null;
  }
}

/** The result for a completed tool item. */
function toolResultFor(item: Json): Extract<EventBody, { type: "tool.result" }> | null {
  const id = str(item.id);
  const status = str(item.status);
  const failed = status === "failed" || status === "declined";
  switch (item.type) {
    case "commandExecution": {
      const out = str(item.aggregatedOutput);
      const exit = typeof item.exitCode === "number" ? item.exitCode : null;
      const isError = failed || (exit !== null && exit !== 0);
      const note = status === "declined" ? "The user denied this command." : "";
      return {
        type: "tool.result",
        toolUseId: id,
        isError,
        content: truncate(note || out || (exit !== null ? `(exit code ${exit})` : "")),
      };
    }
    case "fileChange":
      return {
        type: "tool.result",
        toolUseId: id,
        isError: failed,
        content:
          status === "declined"
            ? "The user denied this change."
            : failed
              ? "The change could not be applied."
              : "Applied.",
      };
    case "mcpToolCall": {
      const err = obj(item.error);
      if (err.message)
        return { type: "tool.result", toolUseId: id, isError: true, content: str(err.message) };
      const content = obj(item.result).content;
      const text = Array.isArray(content)
        ? content
            .map((c) => (obj(c).type === "text" ? str(obj(c).text) : `[${str(obj(c).type)}]`))
            .join("\n")
        : "";
      return { type: "tool.result", toolUseId: id, isError: failed, content: truncate(text) };
    }
    case "dynamicToolCall": {
      const items = Array.isArray(item.contentItems) ? item.contentItems : [];
      const text = items.map((c) => str(obj(c).text) || JSON.stringify(c)).join("\n");
      return {
        type: "tool.result",
        toolUseId: id,
        isError: failed || item.success === false,
        content: truncate(text),
      };
    }
    case "webSearch":
    case "imageView":
      return { type: "tool.result", toolUseId: id, isError: failed, content: "" };
    default:
      return null;
  }
}

/**
 * Translates one app-server notification into Rig outputs.
 * Returns `completed` once the turn is over.
 */
export function translateCodex(
  method: string,
  params: unknown,
  state: CodexTurnState,
  warn: (msg: string) => void = () => {},
): { outputs: ProviderOutput[]; completed?: Extract<EventBody, { type: "turn.completed" }> } {
  const p = obj(params);
  const ev = (body: EventBody): ProviderOutput => ({ kind: "event", body });
  switch (method) {
    case "turn/plan/updated": {
      const steps = (Array.isArray(p.plan) ? p.plan : []).map((s) => {
        const step = obj(s);
        const status = str(step.status);
        return {
          text: str(step.step),
          status:
            status === "completed"
              ? ("completed" as const)
              : status === "inProgress" || status === "in_progress"
                ? ("in_progress" as const)
                : ("pending" as const),
        };
      });
      return { outputs: steps.length ? [ev({ type: "plan.updated", steps })] : [] };
    }
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
      return {
        outputs: str(p.delta) ? [{ kind: "delta", text: str(p.delta), reasoning: true }] : [],
      };
    case "item/agentMessage/delta":
      return { outputs: str(p.delta) ? [{ kind: "delta", text: str(p.delta) }] : [] };
    case "item/started": {
      const item = obj(p.item);
      if (item.type === "fileChange") state.items.set(str(item.id), item);
      const call = toolCallFor(item);
      return { outputs: call ? [ev(call)] : [] };
    }
    case "item/completed": {
      const item = obj(p.item);
      switch (item.type) {
        case "agentMessage":
          return {
            outputs: str(item.text).trim()
              ? [ev({ type: "assistant.text", text: str(item.text) })]
              : [],
          };
        case "reasoning": {
          const parts = [...(Array.isArray(item.summary) ? item.summary : [])]
            .map(str)
            .filter(Boolean);
          const text = parts.join("\n\n").trim();
          return { outputs: text ? [ev({ type: "reasoning.text", text })] : [] };
        }
        case "plan":
          return {
            outputs: str(item.text).trim()
              ? [ev({ type: "reasoning.text", text: `Plan:\n${str(item.text)}` })]
              : [],
          };
        case "contextCompaction":
          return {
            outputs: [
              ev({
                type: "notice",
                level: "info",
                text: "Codex summarized earlier messages to free up context.",
              }),
            ],
          };
        case "userMessage":
        case "hookPrompt":
        case "enteredReviewMode":
        case "exitedReviewMode":
          return { outputs: [] };
        default: {
          if (item.type === "fileChange") state.items.delete(str(item.id));
          const result = toolResultFor(item);
          if (result) return { outputs: [ev(result)] };
          const t = str(item.type) || "unknown";
          if (!state.unknown.has(t)) {
            state.unknown.add(t);
            warn(`Codex item type "${t}" isn't shown by Rig yet`);
          }
          return { outputs: [] };
        }
      }
    }
    case "error": {
      const e = obj(p.error);
      if (p.willRetry === true) return { outputs: [] };
      state.lastError =
        [str(e.message), str(e.additionalDetails)].filter(Boolean).join("\n") || null;
      return { outputs: [] };
    }
    case "thread/tokenUsage/updated": {
      // `last` is one model request; OpenAI counts cached input inside inputTokens.
      const u = obj(p.tokenUsage);
      const last = obj(u.last);
      const cached = num(last.cachedInputTokens);
      const turnId = str(p.turnId);
      const prev = state.usage.get(turnId) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      state.usage.set(turnId, {
        input: prev.input + Math.max(0, num(last.inputTokens) - cached),
        output: prev.output + num(last.outputTokens),
        cacheRead: prev.cacheRead + cached,
        cacheWrite: prev.cacheWrite + num(last.cacheWriteInputTokens),
      });
      state.context.set(turnId, num(last.inputTokens) + num(last.outputTokens));
      state.window = num(u.modelContextWindow) || state.window;
      return { outputs: [] };
    }
    case "turn/completed": {
      const turn = obj(p.turn);
      const status = str(turn.status);
      const durationMs = typeof turn.durationMs === "number" ? turn.durationMs : undefined;
      if (status === "completed")
        return {
          outputs: [],
          completed: {
            type: "turn.completed",
            outcome: "success",
            durationMs,
            ...codexUsage(state, str(turn.id)),
          },
        };
      if (status === "interrupted")
        return {
          outputs: [],
          completed: { type: "turn.completed", outcome: "interrupted", message: "Stopped." },
        };
      const err = obj(turn.error);
      const message =
        [str(err.message), str(err.additionalDetails)].filter(Boolean).join("\n") ||
        state.lastError ||
        "Codex reported that the turn failed.";
      return {
        outputs: [],
        completed: {
          type: "turn.completed",
          outcome: "error",
          message: friendlyError(message),
          durationMs,
        },
      };
    }
    default:
      return { outputs: [] };
  }
}

/** Rewrites auth failures into something actionable. */
function friendlyError(message: string): string {
  if (/401|unauthori[sz]ed|missing bearer/i.test(message))
    return `Codex is not signed in. Run \`${SIGN_IN}\` in Terminal, then try again.\n\n${message}`;
  return message;
}

const COMMAND_OPTIONS: ApprovalOption[] = [
  { id: "accept", label: "Allow", kind: "allow" },
  { id: "acceptForSession", label: "Allow for this session", kind: "allow" },
  { id: "decline", label: "Deny", kind: "deny" },
];

/** Builds the Rig approval for an app-server request, plus how to answer it. */
export function codexApproval(
  method: string,
  params: unknown,
  state: CodexTurnState,
): { request: ApprovalRequest; respond: (optionId: string) => unknown } | null {
  const p = obj(params);
  switch (method) {
    case "item/commandExecution/requestApproval": {
      const command = str(p.command);
      return {
        request: {
          toolName: "Bash",
          input: { command, cwd: str(p.cwd), reason: str(p.reason) || undefined },
          kind: "command",
          title: command ? `Run ${command.split("\n")[0]}` : "Run a command",
          options: COMMAND_OPTIONS,
        },
        respond: (optionId) => ({ decision: optionId }),
      };
    }
    case "item/fileChange/requestApproval": {
      const item = state.items.get(str(p.itemId));
      const changes = Array.isArray(item?.changes) ? item.changes : [];
      const files = changes.map((c) => str(obj(c).path)).filter(Boolean);
      return {
        request: {
          toolName: "Patch",
          input: { changes, reason: str(p.reason) || undefined },
          kind: "file",
          title:
            files.length === 1
              ? `Edit ${files[0]}`
              : files.length
                ? `Edit ${files.length} files`
                : "Edit files",
          options: COMMAND_OPTIONS,
        },
        respond: (optionId) => ({ decision: optionId }),
      };
    }
    case "item/permissions/requestApproval": {
      const requested = obj(p.permissions);
      const grant: Json = {};
      if (requested.network) grant.network = requested.network;
      if (requested.fileSystem) grant.fileSystem = requested.fileSystem;
      return {
        request: {
          toolName: "Permissions",
          input: { reason: str(p.reason) || undefined, permissions: requested, cwd: str(p.cwd) },
          kind: "permission",
          title: str(p.reason) || "Grant extra permissions",
          options: [
            { id: "turn", label: "Allow for this turn", kind: "allow" },
            { id: "session", label: "Allow for this session", kind: "allow" },
            { id: "deny", label: "Deny", kind: "deny" },
          ],
        },
        // Denying = granting nothing.
        respond: (optionId) =>
          optionId === "deny"
            ? { permissions: {}, scope: "turn" }
            : { permissions: grant, scope: optionId === "session" ? "session" : "turn" },
      };
    }
    default:
      return null;
  }
}

// ---------- Process management ----------

type Sink = {
  state: CodexTurnState;
  input: TurnInput;
  queue: AsyncQueue<ProviderOutput>;
  onCompleted: (c: Extract<EventBody, { type: "turn.completed" }>) => void;
};

export type CodexOptions = {
  /**
   * Command to start the app server; defaults to the `codex` binary on this machine.
   * When set (tests), CLI version detection is skipped.
   */
  command?: () => string | null;
  args?: string[];
  log?: (msg: string) => void;
  requestTimeoutMs?: number;
};

/** One shared `codex app-server` process with request routing per Codex thread. */
class CodexServer {
  private proc: AgentProcess | null = null;
  private peer: JsonRpcPeer | null = null;
  private starting: Promise<JsonRpcPeer> | null = null;
  readonly sinks = new Map<string, Sink>();

  constructor(private opts: CodexOptions) {}

  private log(msg: string) {
    (this.opts.log ?? ((m: string) => console.log(`[rig:codex] ${m}`)))(msg);
  }

  /** Starts the app server if needed and returns a ready peer. */
  /** The vault secrets the running process was started with (vaultFingerprint). */
  private secrets = "";
  private retired = new WeakSet<AgentProcess>();

  ensure(): Promise<JsonRpcPeer> {
    // One process serves every thread, so its environment only changes on a restart: when a
    // secret for all projects was saved or changed, restart it once nothing is running in it.
    // (Secrets for one project come from `rig-secret`: this process isn't in any project.)
    if (
      this.peer &&
      this.proc?.running &&
      !this.starting &&
      this.sinks.size === 0 &&
      this.secrets !== vaultFingerprint(homedir())
    ) {
      const old = this.proc;
      this.retired.add(old);
      this.proc = null;
      this.peer = null;
      void old.stop();
    }
    if (this.peer && this.proc?.running) return Promise.resolve(this.peer);
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(): Promise<JsonRpcPeer> {
    const command = (this.opts.command ?? (() => findBinary(["codex"])))();
    if (!command) throw new Error(`Codex is not installed. Install it with: ${INSTALL}`);
    let peer!: JsonRpcPeer;
    this.secrets = vaultFingerprint(homedir());
    const proc = new AgentProcess({
      command,
      args: this.opts.args ?? ["app-server"],
      cwd: homedir(),
      onLine: (l) => peer.receive(l),
      onWarning: (w) => this.log(w),
    });
    peer = new JsonRpcPeer({
      send: (l) => proc.write(l),
      defaultTimeoutMs: this.opts.requestTimeoutMs ?? 60_000,
      onNotification: (method, params) => this.route(method, params),
      onRequest: (method, params) => this.handleRequest(method, params),
      onWarning: (w) => this.log(w),
    });
    void proc.exited.then((exit) => {
      const tail = proc.stderrTail();
      const err = new Error(
        `Codex stopped unexpectedly (${exit.signal ?? `exit code ${exit.code}`}).${tail ? `\n${tail}` : ""}`,
      );
      peer.close(err);
      // Restarted on purpose (ensure): the threads now run in the new process.
      if (this.retired.has(proc)) return;
      if (this.proc === proc) {
        this.proc = null;
        this.peer = null;
      }
      for (const sink of this.sinks.values()) sink.queue.fail(err);
      this.sinks.clear();
    });
    try {
      await peer.request(
        "initialize",
        { clientInfo: { name: "rig", title: "Rig", version: VERSION } },
        30_000,
      );
      peer.notify("initialized");
    } catch (e) {
      await proc.stop(500);
      const tail = proc.stderrTail();
      throw new Error(
        `Codex app-server failed to start: ${(e as Error).message}${tail ? `\n${tail}` : ""}`,
      );
    }
    this.proc = proc;
    this.peer = peer;
    return peer;
  }

  private route(method: string, params: unknown) {
    const threadId = str(obj(params).threadId);
    const sink = threadId ? this.sinks.get(threadId) : undefined;
    if (!sink) return;
    const { outputs, completed } = translateCodex(method, params, sink.state, (m) => this.log(m));
    for (const o of outputs) sink.queue.push(o);
    if (completed) sink.onCompleted(completed);
  }

  private async handleRequest(method: string, params: unknown): Promise<unknown> {
    const threadId = str(obj(params).threadId);
    const sink = threadId ? this.sinks.get(threadId) : undefined;
    // Questions and MCP forms aren't supported yet: decline so Codex doesn't wait forever.
    if (method === "mcpServer/elicitation/request") {
      sink?.queue.push({
        kind: "event",
        body: {
          type: "notice",
          level: "warning",
          text: "Codex asked for input through an MCP form, which Rig can't show yet. It was declined.",
        },
      });
      return { action: "decline", content: null, _meta: null };
    }
    if (method === "item/tool/requestUserInput") {
      sink?.queue.push({
        kind: "event",
        body: {
          type: "notice",
          level: "warning",
          text: "Codex asked a question Rig can't show yet, so it continued without an answer.",
        },
      });
      return { answers: {} };
    }
    const approval = codexApproval(method, params, sink?.state ?? newCodexTurnState());
    if (!approval) throw new RpcError(METHOD_NOT_FOUND, `Rig does not handle ${method}`);
    if (!sink)
      return approval.respond(
        approval.request.options?.find((o) => o.kind === "deny")?.id ?? "decline",
      );
    const answer = await sink.input.requestApproval(approval.request, sink.input.signal);
    return approval.respond(answer.optionId);
  }

  async stop() {
    const proc = this.proc;
    this.proc = null;
    this.peer = null;
    await proc?.stop();
  }
}

export function createCodexProvider(opts: CodexOptions = {}): ProviderAdapter {
  const server = new CodexServer(opts);
  const baseDetect = cliDetector({
    names: ["codex"],
    minVersion: "0.177.0",
    install: INSTALL,
    upgrade: "npm install -g @openai/codex@latest",
  });

  /** Asks the app server whether an account is needed and present (works with custom providers too). */
  const accountState = async (): Promise<boolean> => {
    const peer = await server.ensure();
    const r = obj(await peer.request("account/read", {}, 15_000));
    return !(r.requiresOpenaiAuth === true && !r.account);
  };

  return {
    id: "codex",
    name: "Codex",
    capabilities: { approvals: "per-tool", resume: true },

    async detect(): Promise<Detection> {
      const d = opts.command
        ? { ok: true, installed: true, version: "test", signedIn: null, detail: null, fix: null }
        : await baseDetect();
      if (!d.ok) return d;
      try {
        const signedIn = await accountState();
        return signedIn
          ? { ...d, signedIn: true, detail: null, fix: null }
          : { ...d, ok: false, signedIn: false, detail: "Not signed in", fix: SIGN_IN };
      } catch (e) {
        return { ...d, ok: false, detail: (e as Error).message, fix: null };
      }
    },

    async listModels(): Promise<ModelOption[]> {
      try {
        const peer = await server.ensure();
        const r = obj(await peer.request("model/list", {}, 15_000));
        const data = Array.isArray(r.data) ? r.data : [];
        return data
          .map(obj)
          .filter((m) => m.hidden !== true && str(m.id))
          .map((m) => ({ id: str(m.model) || str(m.id), label: str(m.displayName) || str(m.id) }));
      } catch {
        return [];
      }
    },

    async *runTurn(input: TurnInput): AsyncGenerator<ProviderOutput> {
      const peer = await server.ensure();
      if (!(await accountState()))
        throw new Error(`Codex is not signed in. Run \`${SIGN_IN}\` in Terminal, then try again.`);

      const policy = codexThreadPolicy(input.mode);
      const threadParams = {
        cwd: input.cwd,
        model: input.model,
        ...policy,
        developerInstructions:
          [input.saveTokens ? TOKEN_SAVER_INSTRUCTIONS : "", agentGitHubNote()]
            .filter(Boolean)
            .join("\n\n") || null,
      };

      let thread: Json;
      let resumed = false;
      if (input.sessionId) {
        try {
          thread = obj(
            await peer.request("thread/resume", { threadId: input.sessionId, ...threadParams }),
          );
          resumed = true;
        } catch (e) {
          if (!(e instanceof RpcError)) throw e;
          thread = obj(await peer.request("thread/start", threadParams));
          yield {
            kind: "event",
            body: {
              type: "notice",
              level: "warning",
              text: `The previous Codex session couldn't be resumed (${e.message}), so this message starts a new one. Earlier context isn't available to Codex.`,
            },
          };
        }
      } else thread = obj(await peer.request("thread/start", threadParams));

      const threadId = str(obj(thread.thread).id);
      if (!threadId) throw new Error("Codex did not return a thread id");
      if (!resumed || threadId !== input.sessionId)
        yield {
          kind: "session",
          sessionId: threadId,
          model: str(thread.model) || input.model || "codex",
        };

      const queue = new AsyncQueue<ProviderOutput>();
      let completion = null as Extract<EventBody, { type: "turn.completed" }> | null;
      const sink: Sink = {
        state: newCodexTurnState(),
        input,
        queue,
        onCompleted: (c) => {
          completion = c;
          queue.end();
        },
      };
      if (server.sinks.has(threadId))
        throw new Error("This Codex thread is already running a turn");
      server.sinks.set(threadId, sink);

      let turnId: string | null = null;
      const interrupt = async () => {
        if (!turnId || queue.ended) return;
        await peer.request("turn/interrupt", { threadId, turnId }, 10_000).catch(() => {});
        // If Codex doesn't confirm, end the turn ourselves.
        setTimeout(() => queue.end(), 5_000);
      };
      const onAbort = () => void interrupt();
      input.signal.addEventListener("abort", onAbort, { once: true });

      try {
        // Stopped before the turn began (e.g. while the session was being created): don't start it.
        if (input.signal.aborted) return;
        const started = obj(
          await peer.request("turn/start", {
            threadId,
            input: [
              ...(input.prompt.trim()
                ? [{ type: "text", text: input.prompt, text_elements: [] }]
                : []),
              ...input.images.map((image) => ({ type: "localImage", path: image.path })),
            ],
            ...(input.model ? { model: input.model } : {}),
          }),
        );
        turnId = str(obj(started.turn).id) || null;
        if (input.signal.aborted) void interrupt();
        for await (const out of queue) yield out;
        if (completion) yield { kind: "event", body: completion };
      } finally {
        input.signal.removeEventListener("abort", onAbort);
        if (server.sinks.get(threadId) === sink) server.sinks.delete(threadId);
      }
    },

    // Codex copies the thread through that turn; later turns are left out.
    fork: async ({ cwd, sessionId, turnRef }) => {
      const peer = await server.ensure();
      const r = obj(
        await peer.request("thread/fork", {
          threadId: sessionId,
          lastTurnId: turnRef,
          cwd,
          excludeTurns: true,
        }),
      );
      const id = str(obj(r.thread).id);
      if (!id) throw new Error("Codex did not return the new thread's id");
      return id;
    },

    shutdown: () => server.stop(),
  };
}

export const codexProvider = createCodexProvider();
