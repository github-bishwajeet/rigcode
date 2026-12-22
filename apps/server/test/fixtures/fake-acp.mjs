#!/usr/bin/env node
// Fake ACP v1 agent modelled on opencode 1.19.6 / gemini-cli 0.73.0 traffic.
// Env: FAKE_ACP_UNAUTH=1 (session/new fails), FAKE_ACP_LOAD_ONLY=1 (no resume, load replays history).
// Prompt keywords: tool, slow, fail, crash, think, plan, maxtok, unknown, stubborn.
import { createInterface } from "node:readline";

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const update = (sessionId, u) =>
  send({ method: "session/update", params: { sessionId, update: u } });
const sessions = new Map(); // id -> { model, history: [] }
const waiting = new Map();
const cancels = new Map();
let n = 0;
const ask = (method, params) => {
  const id = n++;
  send({ id, method, params });
  return new Promise((r) => waiting.set(id, r));
};
const modelOption = (current) => ({
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: current,
      options: [
        { value: "m/one", name: "One" },
        { value: "m/two", name: "Two" },
      ],
    },
  ],
});

async function prompt(id, sessionId, text) {
  const s = sessions.get(sessionId);
  s.history.push(text);
  const cancelled = new Promise((r) => cancels.set(sessionId, r));
  const reply = (stopReason) => {
    cancels.delete(sessionId);
    send({ id, result: { stopReason } });
  };
  if (text.includes("crash")) {
    process.stderr.write("fatal: fake acp crash\n");
    process.exit(7);
  }
  if (text.includes("fail"))
    return send({ id, error: { code: -32603, message: "Internal error: provider exploded" } });
  if (text.includes("unauthorized"))
    return send({ id, error: { code: -32000, message: "401 unauthorized" } });
  update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] });
  if (text.includes("think")) {
    for (const w of ["Let me ", "think."])
      update(sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: w },
      });
  }
  if (text.includes("plan")) {
    update(sessionId, {
      sessionUpdate: "plan",
      entries: [
        { content: "Read", status: "completed", priority: "high" },
        { content: "Edit", status: "pending", priority: "high" },
      ],
    });
  }
  if (text.includes("unknown")) {
    update(sessionId, { sessionUpdate: "hologram_update" });
    update(sessionId, { sessionUpdate: "hologram_update" });
  }
  if (text.includes("tool")) {
    const toolCallId = `call_${n++}`;
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId,
      title: "bash",
      kind: "execute",
      status: "pending",
      locations: [],
      rawInput: {},
    });
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "in_progress",
      kind: "execute",
      title: "ls -la",
      rawInput: { command: "ls -la" },
    });
    const r = await Promise.race([
      ask("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId,
          title: "ls -la",
          kind: "execute",
          status: "pending",
          rawInput: { command: "ls -la" },
        },
        // "alwaysfirst": list "always" first, as Gemini does for edits.
        options: text.includes("alwaysfirst")
          ? [
              { optionId: "always", kind: "allow_always", name: "Allow All Edits" },
              { optionId: "once", kind: "allow_once", name: "Allow once" },
              { optionId: "reject", kind: "reject_once", name: "Reject" },
            ]
          : [
              { optionId: "once", kind: "allow_once", name: "Allow once" },
              { optionId: "always", kind: "allow_always", name: "Always allow" },
              { optionId: "reject", kind: "reject_once", name: "Reject" },
            ],
      }),
      cancelled.then(() => ({ result: { outcome: { outcome: "cancelled" } } })),
    ]);
    const o = r.result?.outcome;
    if (o?.outcome === "cancelled") return reply("cancelled");
    const ok = o?.outcome === "selected" && o.optionId !== "reject";
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: ok ? "completed" : "failed",
      content: [
        {
          type: "content",
          content: { type: "text", text: ok ? "a.txt\nb.txt" : "Rejected by user" },
        },
      ],
    });
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: "m0",
      content: { type: "text", text: `option=${o?.optionId}` },
    });
  }
  if (text.includes("slow") || text.includes("stubborn")) {
    await cancelled;
    if (text.includes("stubborn")) return; // never answers the prompt
    return reply("cancelled");
  }
  if (text.includes("maxtok")) return reply("max_tokens");
  const words = `ACP says: ${text}`.split(/(?<= )/);
  for (const w of words)
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: "m1",
      content: { type: "text", text: w },
    });
  update(sessionId, { sessionUpdate: "usage_update", used: 1, size: 2 });
  reply("end_turn");
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) return waiting.get(msg.id)?.(msg);
  const { id, method, params = {} } = msg;
  const ok = (result) => send({ id, result });
  const fail = (code, message) => send({ id, error: { code, message } });
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: 1,
        agentCapabilities: process.env.FAKE_ACP_LOAD_ONLY
          ? { loadSession: true }
          : { loadSession: true, sessionCapabilities: { resume: {} } },
        authMethods: [],
        agentInfo: { name: "fake-acp", version: "1.0.0" },
      });
    case "session/new": {
      if (process.env.FAKE_ACP_UNAUTH)
        return fail(-32000, "Gemini API key is missing or not configured.");
      const sid = `ses_${process.pid}_${n++}`;
      sessions.set(sid, { model: "m/one", history: [] });
      return ok({ sessionId: sid, ...modelOption("m/one") });
    }
    case "session/resume":
      if (!sessions.has(params.sessionId))
        return fail(-32603, "Internal error: OpenCode service failure");
      return ok(modelOption(sessions.get(params.sessionId).model));
    case "session/load": {
      const s = sessions.get(params.sessionId);
      if (!s) return fail(-32603, "session not found");
      for (const h of s.history)
        update(params.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `REPLAY ${h}` },
        });
      return ok(modelOption(s.model));
    }
    case "session/set_config_option": {
      const s = sessions.get(params.sessionId);
      if (!s) return fail(-32603, "no session");
      if (!["m/one", "m/two"].includes(params.value))
        return fail(-32602, `unknown model ${params.value}`);
      s.model = params.value;
      return ok(modelOption(s.model));
    }
    case "session/prompt":
      if (!sessions.has(params.sessionId)) return fail(-32603, "no session");
      return void prompt(id, params.sessionId, params.prompt?.[0]?.text ?? "");
    case "session/cancel":
      return cancels.get(params.sessionId)?.();
    default:
      if (id !== undefined) return fail(-32601, `Method not found: ${method}`);
  }
});
