/**
 * Generic adapter for agents speaking the Agent Client Protocol (ACP v1) over stdio:
 * Gemini CLI (`gemini --acp`), OpenCode (`opencode acp`), Pi (`pi-acp` bridge),
 * Kiro (`kiro-cli acp`), fx (`fx acp`), Grok (`grok agent stdio`), Muse (`muse-acp` bridge),
 * and Antigravity (`agy acp`).
 * One agent process per provider serves every Rig thread; sessions are routed by session id.
 *
 * Wave 2 registry agents: see REGISTRY.md in this folder for how to add a new ACP binary
 * (`AcpSpec.id`, `binaries`, `args`, display `name`) without redesign.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ApprovalKind,
  ApprovalOption,
  EventBody,
  ModelOption,
  ProviderCapabilities,
  ProviderId,
} from "@rigcode/contracts";
import { compareVersions, findBinary, parseVersion, runQuick } from "../agents/detect.js";
import { JsonRpcPeer, RpcError } from "../agents/json-rpc.js";
import { AgentProcess } from "../agents/process.js";
import { AsyncQueue } from "../agents/queue.js";
import { VERSION } from "../config.js";
import { opencodeLocalModels, opencodeOllamaProvider } from "../local-models.js";
import { vaultFingerprint } from "../vault.js";
import { cliDetector } from "./registry.js";
import {
  type ApprovalRequest,
  type Detection,
  type ProviderAdapter,
  type ProviderOutput,
  promptWithImagePaths,
  type TurnInput,
} from "./types.js";

const MAX_OUTPUT_CHARS = 20_000;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const truncate = (s: string) =>
  s.length > MAX_OUTPUT_CHARS ? `${s.slice(0, MAX_OUTPUT_CHARS)}\n… (truncated)` : s;

// ---------- Translation (pure, unit-tested) ----------

type ToolState = {
  id: string;
  kind: string;
  title: string;
  rawInput: Json;
  content: unknown[];
  locations: unknown[];
  emitted: boolean;
  done: boolean;
};

export type AcpTurnState = {
  tools: Map<string, ToolState>;
  text: string;
  thought: string;
  messageId: string | null;
  unknown: Set<string>;
};

export const newAcpTurnState = (): AcpTurnState => ({
  tools: new Map(),
  text: "",
  thought: "",
  messageId: null,
  unknown: new Set(),
});

const ev = (body: EventBody): ProviderOutput => ({ kind: "event", body });

/** Emits buffered message/thought text as persisted events. */
export function flushText(state: AcpTurnState): ProviderOutput[] {
  const out: ProviderOutput[] = [];
  if (state.thought.trim()) out.push(ev({ type: "reasoning.text", text: state.thought.trim() }));
  if (state.text.trim()) out.push(ev({ type: "assistant.text", text: state.text }));
  state.thought = "";
  state.text = "";
  return out;
}

/** Maps an ACP tool call onto the Rig tool card that renders it best. */
export function toolCard(
  t: Pick<ToolState, "kind" | "title" | "rawInput" | "content" | "locations">,
): {
  name: string;
  input: Json;
} {
  const raw = t.rawInput;
  const firstPath = str(obj(t.locations[0]).path);
  const path =
    str(raw.filePath) || str(raw.file_path) || str(raw.path) || str(raw.absolute_path) || firstPath;
  const diff = t.content.map(obj).find((c) => c.type === "diff");
  switch (t.kind) {
    case "execute":
      return {
        name: "Bash",
        input: {
          command: str(raw.command) || t.title,
          description: str(raw.description) || undefined,
        },
      };
    case "edit":
    case "delete":
    case "move":
      if (diff) {
        const oldText = typeof diff.oldText === "string" ? diff.oldText : null;
        return oldText === null
          ? {
              name: "Write",
              input: { file_path: str(diff.path) || path, content: str(diff.newText) },
            }
          : {
              name: "Edit",
              input: {
                file_path: str(diff.path) || path,
                old_string: oldText,
                new_string: str(diff.newText),
              },
            };
      }
      if (typeof raw.oldString === "string" || typeof raw.old_string === "string")
        return {
          name: "Edit",
          input: {
            file_path: path,
            old_string: str(raw.oldString) || str(raw.old_string),
            new_string: str(raw.newString) || str(raw.new_string),
          },
        };
      if (typeof raw.content === "string")
        return { name: "Write", input: { file_path: path, content: raw.content } };
      return {
        name: t.kind === "edit" ? "Edit" : t.kind === "delete" ? "Delete" : "Move",
        input: { file_path: path, ...raw },
      };
    case "read":
      return { name: "Read", input: { file_path: path || t.title } };
    case "search":
      return { name: "Grep", input: { pattern: str(raw.pattern) || str(raw.query) || t.title } };
    case "fetch":
      return { name: "WebFetch", input: { url: str(raw.url) || t.title } };
    default:
      return { name: t.title || "Tool", input: raw };
  }
}

function toolText(content: unknown[], rawOutput: unknown): string {
  const parts: string[] = [];
  for (const c of content.map(obj)) {
    if (c.type === "content") {
      const inner = obj(c.content);
      parts.push(inner.type === "text" ? str(inner.text) : `[${str(inner.type)}]`);
    } else if (c.type === "terminal") parts.push("[terminal output]");
  }
  if (!parts.length) {
    const ro = obj(rawOutput);
    if (typeof ro.output === "string") parts.push(ro.output);
    else if (typeof rawOutput === "string") parts.push(rawOutput);
  }
  return truncate(parts.join("\n"));
}

/** tool.call for a tool, once (cards are immutable once persisted). */
export function emitToolCall(state: AcpTurnState, id: string): ProviderOutput[] {
  const t = state.tools.get(id);
  if (!t || t.emitted) return [];
  t.emitted = true;
  const card = toolCard(t);
  return [
    ...flushText(state),
    ev({ type: "tool.call", toolUseId: id, name: card.name, input: card.input }),
  ];
}

/** Translates one `session/update` payload into Rig outputs. */
export function translateAcpUpdate(
  update: unknown,
  state: AcpTurnState,
  warn: (m: string) => void = () => {},
): ProviderOutput[] {
  const u = obj(update);
  const kind = str(u.sessionUpdate);
  switch (kind) {
    case "agent_message_chunk": {
      const c = obj(u.content);
      if (c.type !== "text") return [];
      const out: ProviderOutput[] = [];
      const mid = str(u.messageId) || null;
      if (mid && state.messageId && mid !== state.messageId && state.text)
        out.push(...flushText(state));
      state.messageId = mid ?? state.messageId;
      if (state.thought) {
        // Thinking ends when the answer starts.
        if (state.thought.trim())
          out.push(ev({ type: "reasoning.text", text: state.thought.trim() }));
        state.thought = "";
      }
      state.text += str(c.text);
      if (str(c.text)) out.push({ kind: "delta", text: str(c.text) });
      return out;
    }
    case "agent_thought_chunk": {
      const c = obj(u.content);
      if (c.type !== "text" || !str(c.text)) return [];
      state.thought += str(c.text);
      return [{ kind: "delta", text: str(c.text), reasoning: true }];
    }
    case "tool_call":
    case "tool_call_update": {
      const id = str(u.toolCallId);
      if (!id) return [];
      let t = state.tools.get(id);
      if (!t) {
        t = {
          id,
          kind: "other",
          title: "",
          rawInput: {},
          content: [],
          locations: [],
          emitted: false,
          done: false,
        };
        state.tools.set(id, t);
      }
      if (typeof u.kind === "string") t.kind = u.kind;
      if (typeof u.title === "string" && (!t.title || !t.emitted)) t.title = u.title;
      if (u.rawInput && Object.keys(obj(u.rawInput)).length) t.rawInput = obj(u.rawInput);
      if (Array.isArray(u.content) && u.content.length) t.content = u.content;
      if (Array.isArray(u.locations) && u.locations.length) t.locations = u.locations;
      const status = str(u.status);
      const out: ProviderOutput[] = [];
      // Wait for the input before showing the card (agents often send it in a later update).
      if (status && status !== "pending") out.push(...emitToolCall(state, id));
      if ((status === "completed" || status === "failed") && !t.done) {
        t.done = true;
        out.push(...emitToolCall(state, id));
        const isError = status === "failed";
        const text = toolText(arr(u.content).length ? arr(u.content) : t.content, u.rawOutput);
        out.push(
          ev({
            type: "tool.result",
            toolUseId: id,
            isError,
            content: text || (isError ? "Failed." : ""),
          }),
        );
      }
      return out;
    }
    case "plan": {
      const entries = arr(u.entries).map(obj);
      if (!entries.length) return [];
      const steps = entries.map((e) => ({
        text: str(e.content),
        status:
          str(e.status) === "completed"
            ? ("completed" as const)
            : str(e.status) === "in_progress"
              ? ("in_progress" as const)
              : ("pending" as const),
      }));
      return [...flushText(state), ev({ type: "plan.updated", steps })];
    }
    case "user_message_chunk":
    case "available_commands_update":
    case "current_mode_update":
    case "config_option_update":
    case "usage_update":
    case "session_info_update":
      return [];
    default:
      if (!state.unknown.has(kind)) {
        state.unknown.add(kind);
        warn(`ACP update "${kind || "unknown"}" isn't shown by Rig yet`);
      }
      return [];
  }
}

/** Ends a turn: flushes text, closes tools that never finished, maps the stop reason. */
export function finishAcpTurn(
  stopReason: string,
  state: AcpTurnState,
): { outputs: ProviderOutput[]; completed: Extract<EventBody, { type: "turn.completed" }> } {
  const outputs = flushText(state);
  for (const t of state.tools.values())
    if (!t.done) {
      outputs.push(...emitToolCall(state, t.id));
      outputs.push(
        ev({ type: "tool.result", toolUseId: t.id, isError: true, content: "Did not finish." }),
      );
      t.done = true;
    }
  const messages: Record<string, string> = {
    max_tokens: "The agent hit its output limit before finishing.",
    max_turn_requests: "The agent hit its step limit before finishing.",
    refusal: "The agent declined to continue.",
  };
  const completed: Extract<EventBody, { type: "turn.completed" }> =
    stopReason === "end_turn"
      ? { type: "turn.completed", outcome: "success" }
      : stopReason === "cancelled"
        ? { type: "turn.completed", outcome: "interrupted", message: "Stopped." }
        : {
            type: "turn.completed",
            outcome: "error",
            message:
              messages[stopReason] ?? `The agent stopped (${stopReason || "unknown reason"}).`,
          };
  return { outputs, completed };
}

/** Builds the approval card for `session/request_permission`. */
export function acpApproval(
  params: unknown,
  state: AcpTurnState,
  cwd = "",
): { request: ApprovalRequest; known: boolean } {
  const p = obj(params);
  const tc = obj(p.toolCall);
  const id = str(tc.toolCallId);
  const t = (id && state.tools.get(id)) || undefined;
  const merged = {
    kind: str(tc.kind) || t?.kind || "other",
    title: str(tc.title) || t?.title || "",
    rawInput: Object.keys(obj(tc.rawInput)).length ? obj(tc.rawInput) : (t?.rawInput ?? {}),
    content: arr(tc.content).length ? arr(tc.content) : (t?.content ?? []),
    locations: arr(tc.locations).length ? arr(tc.locations) : (t?.locations ?? []),
  };
  const card = toolCard(merged);
  const approvalKind: ApprovalKind =
    merged.kind === "execute"
      ? "command"
      : ["edit", "delete", "move"].includes(merged.kind)
        ? "file"
        : "other";
  const options: ApprovalOption[] = arr(p.options)
    .map(obj)
    .filter((o) => str(o.optionId))
    .map((o) => ({
      id: str(o.optionId),
      label: str(o.name) || str(o.optionId),
      kind: str(o.kind).startsWith("allow") ? "allow" : "deny",
      // allow_always / reject_always change the agent's own settings for the session.
      ...(str(o.kind).endsWith("_always") ? { persistent: true } : {}),
    }));
  // Agents often use the absolute path as the title; show something readable instead.
  let title = merged.title;
  if (cwd && title.startsWith(`${cwd}/`)) title = title.slice(cwd.length + 1);
  if (approvalKind === "file" && title && !/\s/.test(title))
    title = `${merged.kind === "delete" ? "Delete" : "Edit"} ${title}`;
  return {
    request: {
      toolName: card.name,
      input: card.input,
      kind: approvalKind,
      title: title || undefined,
      options,
    },
    known: !!t,
  };
}

// ---------- Process + sessions ----------

type Sink = { state: AcpTurnState; input: TurnInput; queue: AsyncQueue<ProviderOutput> };

export type AcpSpec = {
  id: ProviderId;
  name: string;
  binaries: string[];
  args: string[];
  /** Extra environment for the agent process. */
  env?: () => NodeJS.ProcessEnv;
  minVersion: string;
  install: string;
  upgrade: string;
  /** Extra sign-in check after the binary is found. */
  signedIn?: () => Promise<boolean | null>;
  signInFix: string;
  /** Turns an agent error into an actionable message. */
  friendlyError?: (message: string) => string;
  listModels?: (bin: string) => Promise<ModelOption[]>;
  capabilities?: ProviderCapabilities;
  /**
   * Replaces the default findBinary + `--version` detection.
   * Use when the ACP binary doesn't support `--version` (e.g. `pi-acp`).
   */
  detect?: () => Promise<Detection>;
  /** Overrides `findBinary(binaries)` when spawning / listing models (e.g. `KIRO_CLI_PATH`). */
  resolveBinary?: () => string | null;
};

export type AcpOptions = {
  /** Test hook: command to start the agent (skips CLI detection). */
  command?: () => string | null;
  args?: string[];
  log?: (msg: string) => void;
};

class AcpServer {
  private proc: AgentProcess | null = null;
  private peer: JsonRpcPeer | null = null;
  private starting: Promise<JsonRpcPeer> | null = null;
  caps: Json = {};
  readonly sinks = new Map<string, Sink>();
  /** Sessions that live in the current process (no need to resume/load them). */
  readonly loaded = new Set<string>();
  /** Sessions being loaded: their history replay must be ignored. */
  readonly replaying = new Set<string>();

  constructor(
    private spec: AcpSpec,
    private opts: AcpOptions,
  ) {}

  log(msg: string) {
    (this.opts.log ?? ((m: string) => console.log(`[rig:${this.spec.id}] ${m}`)))(msg);
  }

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
      this.loaded.clear();
      this.replaying.clear();
      void old.stop();
    }
    if (this.peer && this.proc?.running) return Promise.resolve(this.peer);
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(): Promise<JsonRpcPeer> {
    const command = (
      this.opts.command ?? (() => this.spec.resolveBinary?.() ?? findBinary(this.spec.binaries))
    )();
    if (!command)
      throw new Error(`${this.spec.name} is not installed. Install it with: ${this.spec.install}`);
    let peer!: JsonRpcPeer;
    this.secrets = vaultFingerprint(homedir());
    const proc = new AgentProcess({
      command,
      args: this.opts.args ?? this.spec.args,
      cwd: homedir(),
      env: { ...process.env, ...this.spec.env?.() },
      onLine: (l) => peer.receive(l),
      onWarning: (w) => this.log(w),
    });
    peer = new JsonRpcPeer({
      send: (l) => proc.write(l),
      jsonrpcField: true,
      defaultTimeoutMs: 120_000,
      onNotification: (method, params) => this.route(method, params),
      onRequest: (method, params) => this.handleRequest(method, params),
      onWarning: (w) => this.log(w),
    });
    void proc.exited.then((exit) => {
      const tail = proc.stderrTail();
      const err = new Error(
        `${this.spec.name} stopped unexpectedly (${exit.signal ?? `exit code ${exit.code}`}).${tail ? `\n${tail}` : ""}`,
      );
      peer.close(err);
      // Restarted on purpose (ensure): the sessions now run in the new process.
      if (this.retired.has(proc)) return;
      if (this.proc === proc) {
        this.proc = null;
        this.peer = null;
        this.loaded.clear();
        this.replaying.clear();
      }
      for (const s of this.sinks.values()) s.queue.fail(err);
      this.sinks.clear();
    });
    try {
      const init = obj(
        await peer.request(
          "initialize",
          {
            protocolVersion: 1,
            // Rig doesn't proxy files or terminals: agents use their own tools.
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "rig", title: "Rig", version: VERSION },
          },
          60_000,
        ),
      );
      this.caps = obj(init.agentCapabilities);
    } catch (e) {
      await proc.stop(500);
      const tail = proc.stderrTail();
      throw new Error(
        `${this.spec.name} failed to start: ${(e as Error).message}${tail ? `\n${tail}` : ""}`,
      );
    }
    this.proc = proc;
    this.peer = peer;
    return peer;
  }

  private route(method: string, params: unknown) {
    if (method !== "session/update") return;
    const p = obj(params);
    const sid = str(p.sessionId);
    if (this.replaying.has(sid)) return;
    const sink = this.sinks.get(sid);
    if (!sink) return;
    for (const o of translateAcpUpdate(p.update, sink.state, (m) => this.log(m)))
      sink.queue.push(o);
  }

  private async handleRequest(method: string, params: unknown): Promise<unknown> {
    if (method !== "session/request_permission")
      throw new RpcError(-32601, `Rig does not support ${method}`);
    const sink = this.sinks.get(str(obj(params).sessionId));
    if (!sink || sink.input.signal.aborted) return { outcome: { outcome: "cancelled" } };
    const { request } = acpApproval(params, sink.state, sink.input.cwd);
    if (!request.options?.length) return { outcome: { outcome: "cancelled" } };
    // Show the tool card before asking about it.
    const id = str(obj(obj(params).toolCall).toolCallId);
    if (id && !sink.state.tools.has(id))
      sink.state.tools.set(id, {
        id,
        kind: "other",
        title: request.title ?? "",
        rawInput: obj(request.input),
        content: [],
        locations: [],
        emitted: false,
        done: false,
      });
    for (const o of emitToolCall(sink.state, id)) sink.queue.push(o);
    const answer = await sink.input.requestApproval(request, sink.input.signal);
    if (sink.input.signal.aborted) return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId: answer.optionId } };
  }

  async stop() {
    const proc = this.proc;
    this.proc = null;
    this.peer = null;
    this.loaded.clear();
    await proc?.stop();
  }
}

/** Picks the model via the session's config options (newer ACP) or session/set_model (older). */
async function applyModel(
  peer: JsonRpcPeer,
  sessionId: string,
  session: Json,
  model: string,
): Promise<string | null> {
  const option = arr(session.configOptions)
    .map(obj)
    .find((c) => c.id === "model" || c.category === "model");
  if (option) {
    if (str(option.currentValue) === model) return null;
    await peer.request(
      "session/set_config_option",
      { sessionId, configId: str(option.id), value: model },
      30_000,
    );
    return null;
  }
  if (session.models) {
    await peer.request("session/set_model", { sessionId, modelId: model }, 30_000);
    return null;
  }
  return "This agent doesn't let Rig choose the model, so it used its default.";
}

const currentModel = (session: Json): string | null => {
  const option = arr(session.configOptions)
    .map(obj)
    .find((c) => c.id === "model" || c.category === "model");
  return str(option?.currentValue) || str(obj(session.models).currentModelId) || null;
};

export function createAcpProvider(spec: AcpSpec, opts: AcpOptions = {}): ProviderAdapter {
  const server = new AcpServer(spec, opts);
  const baseDetect =
    spec.detect ??
    cliDetector({
      names: spec.binaries,
      minVersion: spec.minVersion,
      install: spec.install,
      upgrade: spec.upgrade,
      signedIn: spec.signedIn ? () => spec.signedIn?.() ?? Promise.resolve(null) : undefined,
      signInFix: spec.signInFix,
    });
  const friendly = (m: string) => spec.friendlyError?.(m) ?? m;

  return {
    id: spec.id,
    name: spec.name,
    capabilities: spec.capabilities ?? { approvals: "per-tool", resume: true },

    async detect(): Promise<Detection> {
      if (opts.command)
        return {
          ok: true,
          installed: true,
          version: "test",
          signedIn: null,
          detail: null,
          fix: null,
        };
      return baseDetect();
    },

    async listModels() {
      const bin = opts.command ? null : (spec.resolveBinary?.() ?? findBinary(spec.binaries));
      if (!bin || !spec.listModels) return [];
      return spec.listModels(bin).catch(() => []);
    },

    async *runTurn(input: TurnInput): AsyncGenerator<ProviderOutput> {
      const peer = await server.ensure();
      const sessionParams = { cwd: input.cwd, mcpServers: [] };
      const sessionCaps = obj(server.caps.sessionCapabilities);

      let sessionId = input.sessionId;
      let session: Json = {};
      let isNew = false;
      if (sessionId && !server.loaded.has(sessionId)) {
        try {
          if (sessionCaps.resume)
            session = obj(await peer.request("session/resume", { sessionId, ...sessionParams }));
          else if (server.caps.loadSession) {
            server.replaying.add(sessionId);
            try {
              session = obj(await peer.request("session/load", { sessionId, ...sessionParams }));
            } finally {
              server.replaying.delete(sessionId);
            }
          } else throw new RpcError(-32601, "this agent can't reopen sessions");
          server.loaded.add(sessionId);
        } catch (e) {
          if (!(e instanceof RpcError)) throw e;
          yield ev({
            type: "notice",
            level: "warning",
            text: `The previous ${spec.name} session couldn't be reopened (${e.message}), so this message starts a new one. Earlier context isn't available to the agent.`,
          });
          sessionId = null;
        }
      }
      if (!sessionId) {
        try {
          session = obj(await peer.request("session/new", sessionParams));
        } catch (e) {
          throw new Error(friendly((e as Error).message));
        }
        sessionId = str(session.sessionId);
        if (!sessionId) throw new Error(`${spec.name} did not return a session id`);
        server.loaded.add(sessionId);
        isNew = true;
      }

      if (input.model) {
        try {
          const note = await applyModel(peer, sessionId, session, input.model);
          if (note) yield ev({ type: "notice", level: "warning", text: note });
        } catch (e) {
          yield ev({
            type: "notice",
            level: "warning",
            text: `Couldn't switch to model "${input.model}" (${(e as Error).message}). Using the agent's current model.`,
          });
        }
      }
      if (isNew || sessionId !== input.sessionId)
        yield {
          kind: "session",
          sessionId,
          model: input.model || currentModel(session) || spec.id,
        };

      if (input.signal.aborted) return;
      if (server.sinks.has(sessionId))
        throw new Error(`This ${spec.name} session is already running a turn`);
      const sink: Sink = { state: newAcpTurnState(), input, queue: new AsyncQueue() };
      server.sinks.set(sessionId, sink);
      const sid = sessionId;
      const onAbort = () => {
        peer.notify("session/cancel", { sessionId: sid });
        // If the agent never answers the cancel, end the turn ourselves.
        setTimeout(() => sink.queue.end(), 5_000);
      };
      input.signal.addEventListener("abort", onAbort, { once: true });

      let completion: Extract<EventBody, { type: "turn.completed" }> | null = null;
      const prompt = peer
        .request(
          "session/prompt",
          { sessionId: sid, prompt: [{ type: "text", text: promptWithImagePaths(input) }] },
          0,
        )
        .then((r) => {
          const done = finishAcpTurn(str(obj(r).stopReason), sink.state);
          for (const o of done.outputs) sink.queue.push(o);
          completion = done.completed;
          sink.queue.end();
        })
        .catch((e: Error) => sink.queue.fail(new Error(friendly(e.message))));

      try {
        for await (const out of sink.queue) yield out;
        if (completion) yield ev(completion);
      } finally {
        input.signal.removeEventListener("abort", onAbort);
        if (server.sinks.get(sid) === sink) server.sinks.delete(sid);
        void prompt;
      }
    },

    shutdown: () => server.stop(),
  };
}

// ---------- Gemini CLI ----------

function geminiSignedIn(): Promise<boolean | null> {
  const env = process.env;
  if (
    env.GEMINI_API_KEY ||
    env.GOOGLE_API_KEY ||
    env.GOOGLE_GENAI_USE_VERTEXAI ||
    env.GOOGLE_GENAI_USE_GCA
  )
    return Promise.resolve(true);
  const dir = join(homedir(), ".gemini");
  if (existsSync(join(dir, "oauth_creds.json")) || existsSync(join(dir, "google_accounts.json")))
    return Promise.resolve(true);
  return Promise.resolve(false);
}

export const geminiSpec: AcpSpec = {
  id: "gemini",
  name: "Gemini CLI",
  binaries: ["gemini"],
  args: ["--acp"],
  minVersion: "0.73.0",
  install: "npm install -g @google/gemini-cli",
  upgrade: "npm install -g @google/gemini-cli@latest",
  signedIn: geminiSignedIn,
  signInFix: "gemini",
  friendlyError: (m) =>
    /api key|auth|credential|login/i.test(m)
      ? `Gemini CLI is not signed in. Run \`gemini\` in Terminal once and choose a sign-in method, or set GEMINI_API_KEY.\n\n${m}`
      : m,
};

// ---------- OpenCode ----------

export const opencodeSpec: AcpSpec = {
  id: "opencode",
  name: "OpenCode",
  binaries: ["opencode"],
  args: ["acp"],
  // Make OpenCode ask before edits, commands and web requests, like Rig's other agents.
  // Auto-approve threads answer these prompts automatically.
  env: () => {
    // Merge with any inline config the user already sets.
    let existing: Json = {};
    try {
      existing = obj(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}"));
    } catch {}
    const permission = { ...obj(existing.permission), edit: "ask", bash: "ask", webfetch: "ask" };
    // Free local models from Rig's Local models panel (Ollama), unless the user configured their own.
    const ollama = opencodeOllamaProvider();
    const provider = obj(existing.provider);
    const withLocal = ollama && !provider.ollama ? { ...provider, ollama } : existing.provider;
    return {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        ...existing,
        permission,
        ...(withLocal ? { provider: withLocal } : {}),
      }),
    };
  },
  minVersion: "1.19.0",
  install: "npm install -g opencode-ai",
  upgrade: "npm install -g opencode-ai@latest",
  signInFix: "opencode auth login",
  friendlyError: (m) =>
    /auth|api key|unauthori[sz]ed|401/i.test(m)
      ? `OpenCode couldn't reach its model provider. Run \`opencode auth login\` in Terminal, then try again.\n\n${m}`
      : m,
  listModels: async (bin) => {
    const [r, local] = await Promise.all([
      runQuick(bin, ["models"], 20_000),
      opencodeLocalModels().catch(() => []),
    ]);
    const listed = r.ok
      ? r.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /^[\w.-]+\/[\w.:/-]+$/.test(l))
          .map((id) => ({ id, label: id }))
      : [];
    const ids = new Set(local.map((m) => m.id));
    return [...local, ...listed.filter((m) => !ids.has(m.id))];
  },
};

export const geminiProvider = createAcpProvider(geminiSpec);
export const opencodeProvider = createAcpProvider(opencodeSpec);

// ---------- Pi (via pi-acp bridge) ----------
//
// Pi (`@earendil-works/pi-coding-agent`, binary `pi`) speaks RPC, not ACP.
// `pi-acp` (https://github.com/svkozak/pi-acp) is the ACP↔RPC bridge Zed and the
// ACP registry use. Rig spawns `pi-acp` (empty argv); it then launches `pi --mode rpc`.
// Assumptions (document in REGISTRY.md if they drift):
// - Install both packages; `pi-acp` alone is not enough.
// - `pi-acp` has no `--version`; we read version from its nearby package.json.
// - Auth is `~/.pi/agent/auth.json` and/or provider API-key env vars; sign-in is interactive `pi` + `/login`.
// - Min `pi-acp` 0.0.36; upstream asks for `pi` ≥ 0.99.0 (current line is 1.x).

const PI_INSTALL = "npm install -g @earendil-works/pi-coding-agent pi-acp";
const PI_UPGRADE = "npm install -g @earendil-works/pi-coding-agent@latest pi-acp@latest";

/** Walks from an installed binary up to a package.json and returns its semver. */
function packageVersionNear(bin: string): string | null {
  try {
    let dir = dirname(realpathSync(bin));
    for (let i = 0; i < 8; i++) {
      const pkgPath = join(dir, "package.json");
      if (existsSync(pkgPath)) {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
          name?: string;
          version?: string;
        };
        if (typeof pkg.version === "string") {
          const v = parseVersion(pkg.version);
          if (v) return v;
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function piSignedIn(): Promise<boolean | null> {
  const env = process.env;
  if (
    env.ANTHROPIC_API_KEY ||
    env.OPENAI_API_KEY ||
    env.GEMINI_API_KEY ||
    env.GOOGLE_API_KEY ||
    env.OPENROUTER_API_KEY ||
    env.DEEPSEEK_API_KEY ||
    env.XAI_API_KEY ||
    env.MISTRAL_API_KEY ||
    env.GROQ_API_KEY
  )
    return Promise.resolve(true);
  const authPath = join(
    process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"),
    "auth.json",
  );
  if (!existsSync(authPath)) return Promise.resolve(false);
  try {
    const raw = JSON.parse(readFileSync(authPath, "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length > 0)
      return Promise.resolve(true);
    return Promise.resolve(false);
  } catch {
    return Promise.resolve(null);
  }
}

/** Detection shared by `piSpec` and `upcomingProviders` (pi-acp + pi on PATH). */
export async function detectPi(): Promise<Detection> {
  const acpBin = findBinary(["pi-acp"]);
  if (!acpBin)
    return {
      ok: false,
      installed: false,
      version: null,
      signedIn: null,
      detail: "Not installed",
      fix: PI_INSTALL,
    };
  const version = packageVersionNear(acpBin);
  if (!version)
    return {
      ok: false,
      installed: true,
      version: null,
      signedIn: null,
      detail: "Could not read its version",
      fix: PI_UPGRADE,
    };
  if (compareVersions(version, "0.0.36") < 0)
    return {
      ok: false,
      installed: true,
      version,
      signedIn: null,
      detail: `Version ${version} is older than 0.0.36, the oldest Rig supports`,
      fix: PI_UPGRADE,
    };
  if (!findBinary(["pi"]))
    return {
      ok: false,
      installed: true,
      version,
      signedIn: null,
      detail: "Pi CLI is not installed — pi-acp needs `pi` on PATH",
      fix: "npm install -g @earendil-works/pi-coding-agent",
    };
  const signedIn = await piSignedIn();
  return {
    ok: signedIn !== false,
    installed: true,
    version,
    signedIn,
    detail: signedIn === false ? "Not signed in" : null,
    fix: signedIn === false ? "pi" : null,
  };
}

export const piSpec: AcpSpec = {
  id: "pi",
  name: "Pi",
  binaries: ["pi-acp"],
  args: [],
  minVersion: "0.0.36",
  install: PI_INSTALL,
  upgrade: PI_UPGRADE,
  signedIn: piSignedIn,
  signInFix: "pi",
  detect: detectPi,
  friendlyError: (m) =>
    /api key|auth|credential|login|unauthori[sz]ed|401/i.test(m)
      ? `Pi is not signed in. Run \`pi\` in Terminal and use \`/login\`, or set a provider API key (e.g. ANTHROPIC_API_KEY).\n\n${m}`
      : m,
};

export const piProvider = createAcpProvider(piSpec);

// ---------- Kiro (native `kiro-cli acp`) ----------
//
// AWS Kiro CLI speaks ACP over stdio (`kiro-cli acp`). Rig talks to it directly —
// same shape as Gemini/OpenCode. The community `kiro-acp-bridge` package exists for
// Zed (translates `session/set_config_option` ↔ Kiro's older `session/set_model`);
// Rig's `applyModel` already supports both, so the bridge is unnecessary here.
// Assumptions (document in REGISTRY.md if they drift):
// - Install via https://cli.kiro.dev/install → binary `kiro-cli` (often ~/.local/bin
//   or `/Applications/Kiro CLI.app/Contents/MacOS` on macOS).
// - ACP argv: `["acp"]`. Optional engine: `kiro-cli acp --agent-engine v2|v3` (v2 default).
// - Min version 2.28.0 (verified ACP surface; earlier 2.21+ had ACP but less complete).
// - Auth: `kiro-cli login` (Builder ID / Google / GitHub / IdC). Tokens live in the
//   kiro-cli SQLite DB and/or `~/.aws/sso/cache/kiro-auth-token.json`.
// - Logout: `kiro-cli logout`.

const KIRO_INSTALL = "curl -fsSL https://cli.kiro.dev/install | bash";
const KIRO_UPGRADE = KIRO_INSTALL;
const KIRO_MIN_VERSION = "2.28.0";

/** Path to kiro-cli's credential SQLite DB (platform-specific). */
function kiroCliDbPath(): string {
  const home = homedir();
  if (process.platform === "darwin")
    return join(home, "Library", "Application Support", "kiro-cli", "data.sqlite3");
  if (process.platform === "win32")
    return join(
      process.env.APPDATA || join(home, "AppData", "Roaming"),
      "kiro-cli",
      "data.sqlite3",
    );
  return join(home, ".local", "share", "kiro-cli", "data.sqlite3");
}

function kiroSignedIn(): Promise<boolean | null> {
  if (existsSync(kiroCliDbPath())) return Promise.resolve(true);
  if (existsSync(join(homedir(), ".aws", "sso", "cache", "kiro-auth-token.json")))
    return Promise.resolve(true);
  return Promise.resolve(false);
}

/** Resolves `kiro-cli`, honouring `KIRO_CLI_PATH` like the Zed bridge. */
function findKiroCli(): string | null {
  const override = process.env.KIRO_CLI_PATH?.trim();
  if (override) {
    try {
      if (existsSync(override)) return override;
    } catch {
      /* fall through */
    }
  }
  return findBinary(["kiro-cli"]);
}

/** Detection shared by `kiroSpec` and `upcomingProviders`. */
export async function detectKiro(): Promise<Detection> {
  const bin = findKiroCli();
  if (!bin)
    return {
      ok: false,
      installed: false,
      version: null,
      signedIn: null,
      detail: "Not installed",
      fix: KIRO_INSTALL,
    };
  const v = await runQuick(bin, ["--version"]);
  const version = parseVersion(`${v.stdout}\n${v.stderr}`);
  if (!v.ok || !version)
    return {
      ok: false,
      installed: true,
      version: null,
      signedIn: null,
      detail: v.timedOut ? "Did not respond to --version" : "Could not read its version",
      fix: KIRO_UPGRADE,
    };
  if (compareVersions(version, KIRO_MIN_VERSION) < 0)
    return {
      ok: false,
      installed: true,
      version,
      signedIn: null,
      detail: `Version ${version} is older than ${KIRO_MIN_VERSION}, the oldest Rig supports`,
      fix: KIRO_UPGRADE,
    };
  const signedIn = await kiroSignedIn();
  return {
    ok: signedIn !== false,
    installed: true,
    version,
    signedIn,
    detail: signedIn === false ? "Not signed in" : null,
    fix: signedIn === false ? "kiro-cli login" : null,
  };
}

export const kiroSpec: AcpSpec = {
  id: "kiro",
  name: "Kiro",
  binaries: ["kiro-cli"],
  args: ["acp"],
  minVersion: KIRO_MIN_VERSION,
  install: KIRO_INSTALL,
  upgrade: KIRO_UPGRADE,
  signedIn: kiroSignedIn,
  signInFix: "kiro-cli login",
  detect: detectKiro,
  resolveBinary: findKiroCli,
  friendlyError: (m) =>
    /api key|auth|credential|login|expiredtoken|tokenexpired|invalidgrant|accessdenied|unauthori[sz]ed|not logged in|no valid credentials|authentication required|please log ?in|re-?authenticate|401/i.test(
      m,
    )
      ? `Kiro is not signed in. Run \`kiro-cli login\` in Terminal, then try again.\n\n${m}`
      : m,
};

export const kiroProvider = createAcpProvider(kiroSpec);

// ---------- fx (native `fx acp`, Vercel Labs) ----------
//
// Vercel’s fx coding agent (https://fx.sh, `vercel-labs/fx`) speaks ACP natively over stdio:
// `fx acp`. Same shape as Kiro/OpenCode — no bridge. Not to be confused with Factory Droid
// (`droid exec --output-format acp-daemon` in the ACP registry) or Anton Medvedev’s JSON `fx`.
//
// - Install: `curl -fsSL https://fx.sh/setup.sh | bash` → binary `fx` in `~/.local/bin`.
// - ACP argv: `["acp"]`. Optional `--permission-mode`, `--provider`, `--model`, etc.
// - Auth: `fx login` (vercel / google / codex / grok) or env keys (AI_GATEWAY_API_KEY, …).
//   Linux files under `~/.fx/` (or `$FX_HOME`); macOS often uses Keychain.
// - Logout: `fx logout`. Upgrade: `fx upgrade`.
// - Spawn with `FX_AUTO_UPGRADE=0` so Rig sessions never self-update mid-turn.

const FX_INSTALL = "curl -fsSL https://fx.sh/setup.sh | bash";
const FX_UPGRADE = "fx upgrade";
const FX_MIN_VERSION = "0.0.6";

/** fx home: `$FX_HOME` or `~/.fx`. */
function fxHome(): string {
  return process.env.FX_HOME?.trim() || join(homedir(), ".fx");
}

/**
 * Credential heuristic for fx. Env keys and Linux/file fallbacks are definitive;
 * on macOS Keychain may hold Vercel/Google creds with no files — then return null (unknown)
 * rather than false, so Manage does not nag Sign in incorrectly.
 */
function fxSignedIn(): Promise<boolean | null> {
  const env = process.env;
  if (env.AI_GATEWAY_API_KEY?.trim() || env.VERCEL_OIDC_TOKEN?.trim() || env.GEMINI_API_KEY?.trim())
    return Promise.resolve(true);
  const home = fxHome();
  const files = [
    "auth.json",
    "api-key",
    "google-auth.json",
    "gemini-api-key",
    "chatgpt-auth.json",
    "grok-auth.json",
  ];
  for (const f of files) {
    if (existsSync(join(home, f))) return Promise.resolve(true);
  }
  if (process.platform === "darwin") return Promise.resolve(null);
  return Promise.resolve(false);
}

/** Resolves `fx`, honouring `FX_CLI_PATH` when Dock PATH hides `~/.local/bin`. */
function findFxCli(): string | null {
  const override = process.env.FX_CLI_PATH?.trim();
  if (override) {
    try {
      if (existsSync(override)) return override;
    } catch {
      /* fall through */
    }
  }
  return findBinary(["fx"]);
}

/** Detection shared by `fxSpec` and `upcomingProviders`. */
export async function detectFx(): Promise<Detection> {
  const bin = findFxCli();
  if (!bin)
    return {
      ok: false,
      installed: false,
      version: null,
      signedIn: null,
      detail: "Not installed",
      fix: FX_INSTALL,
    };
  const v = await runQuick(bin, ["--version"]);
  const version = parseVersion(`${v.stdout}\n${v.stderr}`);
  if (!v.ok || !version)
    return {
      ok: false,
      installed: true,
      version: null,
      signedIn: null,
      detail: v.timedOut
        ? "Did not respond to --version"
        : "Could not read its version (is another `fx` on PATH?)",
      fix: FX_UPGRADE,
    };
  if (compareVersions(version, FX_MIN_VERSION) < 0)
    return {
      ok: false,
      installed: true,
      version,
      signedIn: null,
      detail: `Version ${version} is older than ${FX_MIN_VERSION}, the oldest Rig supports`,
      fix: FX_UPGRADE,
    };
  const signedIn = await fxSignedIn();
  return {
    ok: signedIn !== false,
    installed: true,
    version,
    signedIn,
    detail: signedIn === false ? "Not signed in" : null,
    fix: signedIn === false ? "fx login" : null,
  };
}

export const fxSpec: AcpSpec = {
  id: "fx",
  name: "fx",
  binaries: ["fx"],
  args: ["acp"],
  // Prevent background self-updates while Rig holds the ACP process open.
  env: () => ({ FX_AUTO_UPGRADE: "0" }),
  minVersion: FX_MIN_VERSION,
  install: FX_INSTALL,
  upgrade: FX_UPGRADE,
  signedIn: fxSignedIn,
  signInFix: "fx login",
  detect: detectFx,
  resolveBinary: findFxCli,
  friendlyError: (m) =>
    /api key|auth|credential|login|unauthori[sz]ed|not (?:signed|logged) in|no valid credentials|authentication required|please (?:log ?in|sign[- ]?in)|re-?authenticate|401|gateway|vercel/i.test(
      m,
    )
      ? `fx is not signed in. Run \`fx login\` in Terminal (or set AI_GATEWAY_API_KEY), then try again.\n\n${m}`
      : m,
};

export const fxProvider = createAcpProvider(fxSpec);

// ---------- Grok (native `grok agent stdio`, xAI Grok Build) ----------
//
// Official Grok Build CLI (https://x.ai/cli, `xai-org/grok-build`) speaks ACP natively:
// `grok agent stdio`. Same shape as Kiro/fx — no bridge. Not the chat API-only Grok surface.
//
// - Install: `curl -fsSL https://x.ai/cli/install.sh | bash` → binary `grok`.
// - ACP argv: `["agent", "stdio"]`. Also supports `grok agent serve` (WebSocket; unused here).
// - Auth: `grok login` → `~/.grok/auth.json` (or `$GROK_HOME`); or `XAI_API_KEY`.
// - Logout: `grok logout`. Upgrade: `grok update`.
// - Min version 1.0.0 (ACP is a first-class mode; community adapters verify ≥ 1.0.100).

const GROK_INSTALL = "curl -fsSL https://x.ai/cli/install.sh | bash";
const GROK_UPGRADE = "grok update";
const GROK_MIN_VERSION = "1.0.0";

/** Grok home: `$GROK_HOME` or `~/.grok`. */
function grokHome(): string {
  return process.env.GROK_HOME?.trim() || join(homedir(), ".grok");
}

function grokSignedIn(): Promise<boolean | null> {
  if (process.env.XAI_API_KEY?.trim()) return Promise.resolve(true);
  if (existsSync(join(grokHome(), "auth.json"))) return Promise.resolve(true);
  return Promise.resolve(false);
}

/** Resolves `grok`, honouring `GROK_CLI_PATH` / `GROK_BUILD_PATH`. */
function findGrokCli(): string | null {
  for (const key of ["GROK_CLI_PATH", "GROK_BUILD_PATH"] as const) {
    const override = process.env[key]?.trim();
    if (override) {
      try {
        if (existsSync(override)) return override;
      } catch {
        /* fall through */
      }
    }
  }
  return findBinary(["grok"]);
}

/** Detection shared by `grokSpec` and `upcomingProviders`. */
export async function detectGrok(): Promise<Detection> {
  const bin = findGrokCli();
  if (!bin)
    return {
      ok: false,
      installed: false,
      version: null,
      signedIn: null,
      detail: "Not installed",
      fix: GROK_INSTALL,
    };
  const v = await runQuick(bin, ["--version"]);
  const version = parseVersion(`${v.stdout}\n${v.stderr}`);
  if (!v.ok || !version)
    return {
      ok: false,
      installed: true,
      version: null,
      signedIn: null,
      detail: v.timedOut ? "Did not respond to --version" : "Could not read its version",
      fix: GROK_UPGRADE,
    };
  if (compareVersions(version, GROK_MIN_VERSION) < 0)
    return {
      ok: false,
      installed: true,
      version,
      signedIn: null,
      detail: `Version ${version} is older than ${GROK_MIN_VERSION}, the oldest Rig supports`,
      fix: GROK_UPGRADE,
    };
  const signedIn = await grokSignedIn();
  return {
    ok: signedIn !== false,
    installed: true,
    version,
    signedIn,
    detail: signedIn === false ? "Not signed in" : null,
    fix: signedIn === false ? "grok login" : null,
  };
}

export const grokSpec: AcpSpec = {
  id: "grok",
  name: "Grok",
  binaries: ["grok"],
  args: ["agent", "stdio"],
  minVersion: GROK_MIN_VERSION,
  install: GROK_INSTALL,
  upgrade: GROK_UPGRADE,
  signedIn: grokSignedIn,
  signInFix: "grok login",
  detect: detectGrok,
  resolveBinary: findGrokCli,
  friendlyError: (m) =>
    /api key|auth|credential|login|unauthori[sz]ed|not (?:signed|logged) in|no valid credentials|authentication required|please (?:log ?in|sign[- ]?in)|re-?authenticate|401|xai|supergrok/i.test(
      m,
    )
      ? `Grok is not signed in. Run \`grok login\` in Terminal (or set XAI_API_KEY), then try again.\n\n${m}`
      : m,
};

export const grokProvider = createAcpProvider(grokSpec);

// ---------- Muse (via @brokkai/muse-acp bridge) ----------
//
// Meta Muse Code (`muse`) speaks Muse Session Protocol (`muse serve`), not ACP.
// `@brokkai/muse-acp` bridges ACP↔MSP (Zed / JetBrains path). Same pattern as Pi/`pi-acp`.
// Prefer this community bridge over inventing an API-only provider.
//
// - Install Muse: `curl -fsSL https://dev.meta.ai/install.sh | sh` → binary `muse`.
// - Install bridge: `npm install -g @brokkai/muse-acp` → binary `muse-acp` (empty argv).
// - Auth: `~/.config/muse/auth.json` (heuristic); sign-in is interactive `muse`.
// - Min muse-acp 0.29.0. No shell logout one-liner.

const MUSE_INSTALL =
  "curl -fsSL https://dev.meta.ai/install.sh | sh && npm install -g @brokkai/muse-acp";
const MUSE_UPGRADE = "npm install -g @brokkai/muse-acp@latest";
const MUSE_ACP_MIN_VERSION = "0.29.0";

function museSignedIn(): Promise<boolean | null> {
  const authPath = join(homedir(), ".config", "muse", "auth.json");
  if (existsSync(authPath)) {
    try {
      const raw = JSON.parse(readFileSync(authPath, "utf8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length > 0)
        return Promise.resolve(true);
      return Promise.resolve(false);
    } catch {
      return Promise.resolve(null);
    }
  }
  return Promise.resolve(false);
}

function findMuseAcp(): string | null {
  const override = process.env.MUSE_ACP_PATH?.trim();
  if (override) {
    try {
      if (existsSync(override)) return override;
    } catch {
      /* fall through */
    }
  }
  return findBinary(["muse-acp"]);
}

function findMuseCli(): string | null {
  const override = process.env.MUSE_BIN?.trim();
  if (override) {
    try {
      if (existsSync(override)) return override;
    } catch {
      /* fall through */
    }
  }
  return findBinary(["muse"]);
}

/** Detection shared by `museSpec` and `upcomingProviders` (muse-acp + muse on PATH). */
export async function detectMuse(): Promise<Detection> {
  const acpBin = findMuseAcp();
  if (!acpBin)
    return {
      ok: false,
      installed: false,
      version: null,
      signedIn: null,
      detail: "Not installed",
      fix: MUSE_INSTALL,
    };
  // Prefer --version when the binary supports it; fall back to nearby package.json (npm SEA wrapper).
  const v = await runQuick(acpBin, ["--version"]);
  const version = parseVersion(`${v.stdout}\n${v.stderr}`) || packageVersionNear(acpBin);
  if (!version)
    return {
      ok: false,
      installed: true,
      version: null,
      signedIn: null,
      detail: "Could not read its version",
      fix: MUSE_UPGRADE,
    };
  if (compareVersions(version, MUSE_ACP_MIN_VERSION) < 0)
    return {
      ok: false,
      installed: true,
      version,
      signedIn: null,
      detail: `Version ${version} is older than ${MUSE_ACP_MIN_VERSION}, the oldest Rig supports`,
      fix: MUSE_UPGRADE,
    };
  if (!findMuseCli())
    return {
      ok: false,
      installed: true,
      version,
      signedIn: null,
      detail: "Muse CLI is not installed — muse-acp needs `muse` on PATH",
      fix: "curl -fsSL https://dev.meta.ai/install.sh | sh",
    };
  const signedIn = await museSignedIn();
  return {
    ok: signedIn !== false,
    installed: true,
    version,
    signedIn,
    detail: signedIn === false ? "Not signed in" : null,
    fix: signedIn === false ? "muse" : null,
  };
}

export const museSpec: AcpSpec = {
  id: "muse",
  name: "Muse",
  binaries: ["muse-acp"],
  args: [],
  minVersion: MUSE_ACP_MIN_VERSION,
  install: MUSE_INSTALL,
  upgrade: MUSE_UPGRADE,
  signedIn: museSignedIn,
  signInFix: "muse",
  detect: detectMuse,
  resolveBinary: findMuseAcp,
  friendlyError: (m) =>
    /api key|auth|credential|login|unauthori[sz]ed|not (?:signed|logged) in|no valid credentials|authentication required|please (?:log ?in|sign[- ]?in)|re-?authenticate|401|muse/i.test(
      m,
    )
      ? `Muse is not signed in. Run \`muse\` in Terminal and sign in, then try again.\n\n${m}`
      : m,
};

export const museProvider = createAcpProvider(museSpec);

// ---------- Antigravity (native `agy acp`, Google) ----------
//
// Google Antigravity CLI (`agy`, https://antigravity.google) speaks ACP natively: `agy acp`.
// Rig drives that process directly — same as Kiro/fx. Prefer native ACP over community
// `antigravity-acp` / `agy-acp` bridges.
//
// Honest ToS note: Google’s Antigravity terms warn about third-party products accessing the
// service with a personal Antigravity OAuth login. Rig only spawns the official `agy` binary;
// auth stays inside agy. Users who want to avoid that risk should use API-key / Vertex ADC
// auth instead of Antigravity OAuth (see REGISTRY.md).
//
// - Install: `curl -fsSL https://antigravity.google/cli/install.sh | bash` → binary `agy`.
// - ACP argv: `["acp"]`. Min version 1.5.10 (ACP surface used by OpenCode’s agy plugin).
// - Auth: system keyring / Google Sign-In on first `agy` launch; or GEMINI_API_KEY /
//   GOOGLE_APPLICATION_CREDENTIALS. Logout is interactive `/logout` (no shell one-liner).

const AGY_INSTALL = "curl -fsSL https://antigravity.google/cli/install.sh | bash";
const AGY_UPGRADE = AGY_INSTALL;
const AGY_MIN_VERSION = "1.5.10";

/**
 * Credential heuristic for agy. Env keys are definitive; Google OAuth often lives only in the
 * OS keyring — return null (unknown) rather than false so Manage does not nag incorrectly.
 */
function agySignedIn(): Promise<boolean | null> {
  const env = process.env;
  if (
    env.GEMINI_API_KEY?.trim() ||
    env.GOOGLE_API_KEY?.trim() ||
    env.GOOGLE_APPLICATION_CREDENTIALS?.trim()
  )
    return Promise.resolve(true);
  // Weak file signals under ~/.gemini (Antigravity CLI shares Gemini config trees).
  const gemini = join(homedir(), ".gemini");
  if (existsSync(join(gemini, "antigravity-cli")) || existsSync(join(gemini, "oauth_creds.json")))
    return Promise.resolve(true);
  return Promise.resolve(null);
}

/** Resolves `agy`, honouring `AGY_CLI_PATH` / `AGY_BIN`. */
function findAgyCli(): string | null {
  for (const key of ["AGY_CLI_PATH", "AGY_BIN"] as const) {
    const override = process.env[key]?.trim();
    if (override) {
      try {
        if (existsSync(override)) return override;
      } catch {
        /* fall through */
      }
    }
  }
  return findBinary(["agy"]);
}

/** Detection shared by `agySpec` and `upcomingProviders`. */
export async function detectAgy(): Promise<Detection> {
  const bin = findAgyCli();
  if (!bin)
    return {
      ok: false,
      installed: false,
      version: null,
      signedIn: null,
      detail: "Not installed",
      fix: AGY_INSTALL,
    };
  const v = await runQuick(bin, ["--version"]);
  const version = parseVersion(`${v.stdout}\n${v.stderr}`);
  if (!v.ok || !version)
    return {
      ok: false,
      installed: true,
      version: null,
      signedIn: null,
      detail: v.timedOut ? "Did not respond to --version" : "Could not read its version",
      fix: AGY_UPGRADE,
    };
  if (compareVersions(version, AGY_MIN_VERSION) < 0)
    return {
      ok: false,
      installed: true,
      version,
      signedIn: null,
      detail: `Version ${version} is older than ${AGY_MIN_VERSION}, the oldest Rig supports`,
      fix: AGY_UPGRADE,
    };
  const signedIn = await agySignedIn();
  return {
    ok: signedIn !== false,
    installed: true,
    version,
    signedIn,
    detail: signedIn === false ? "Not signed in" : null,
    fix: signedIn === false ? "agy" : null,
  };
}

export const agySpec: AcpSpec = {
  id: "agy",
  name: "Antigravity",
  binaries: ["agy"],
  args: ["acp"],
  minVersion: AGY_MIN_VERSION,
  install: AGY_INSTALL,
  upgrade: AGY_UPGRADE,
  signedIn: agySignedIn,
  signInFix: "agy",
  detect: detectAgy,
  resolveBinary: findAgyCli,
  friendlyError: (m) =>
    /api key|auth|credential|login|unauthori[sz]ed|not (?:signed|logged) in|no valid credentials|authentication required|please (?:log ?in|sign[- ]?in)|re-?authenticate|401|antigravity|agy/i.test(
      m,
    )
      ? `Antigravity is not signed in. Run \`agy\` in Terminal to sign in (or set GEMINI_API_KEY), then try again.\n\n${m}`
      : m,
};

export const agyProvider = createAcpProvider(agySpec);
