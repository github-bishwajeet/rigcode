import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EventBody, ImageUpload, SyncSource } from "@rigcode/contracts";
import { saveImages } from "../files.js";
import { contentText, existsDir, existsFile, home, listDirs, listFiles } from "./util.js";

const MAX_TEXT = 40_000;

type ChatTurn = { role: "user" | "assistant"; text: string; images?: ImageUpload[] };

function trimText(text: string): string {
  const t = text.replace(/\r\n/g, "\n").trim();
  if (t.length <= MAX_TEXT) return t;
  return `${t.slice(0, MAX_TEXT - 1).trimEnd()}…`;
}

/** Text Claude Code / Codex put in user turns that the user didn't write. */
export function isNoiseUser(text: string): boolean {
  if (!text.trim()) return true;
  if (text.startsWith("<environment_context>")) return true;
  if (text.startsWith("<session_context>")) return true;
  if (text.startsWith("<user_info>")) return true;
  if (text.startsWith("<local-command")) return true;
  if (text.startsWith("<task-notification")) return true;
  if (text.startsWith("<command-")) return true;
  if (text.startsWith("This session is being continued from a previous conversation")) return true;
  if (text.startsWith("<pasted_content")) return false; // keep paste text after strip
  return false;
}

const MEDIA: Record<string, ImageUpload["mediaType"]> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
  "image/svg+xml": "image/svg+xml",
};

/** Pull base64 image blocks from Anthropic-style content arrays. */
function extractImages(content: unknown): ImageUpload[] {
  if (!Array.isArray(content)) return [];
  const out: ImageUpload[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as {
      type?: string;
      source?: { type?: string; media_type?: string; data?: string };
      mediaType?: string;
      data?: string;
    };
    if (b.type !== "image") continue;
    const media = b.source?.media_type ?? b.mediaType;
    const data = b.source?.data ?? b.data;
    const mediaType = media ? MEDIA[media] : undefined;
    if (!mediaType || !data) continue;
    out.push({
      name: `imported.${mediaType === "image/svg+xml" ? "svg" : mediaType.split("/")[1]}`,
      mediaType,
      data,
    });
  }
  return out;
}

/** Text blocks only — never tool_result / thinking payloads. */
function textBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: string; text?: string };
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (!b.type && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

/** Collapse consecutive same-role chunks. Keeps the whole conversation. */
function toEvents(turns: ChatTurn[]): EventBody[] {
  const merged: ChatTurn[] = [];
  for (const turn of turns) {
    let text = trimText(turn.text);
    if (turn.role === "user") {
      text = text.replace(/<\/?pasted_content[^>]*>/g, "").trim();
      if (isNoiseUser(text) && !turn.images?.length) continue;
    }
    if (!text && !turn.images?.length) continue;
    const last = merged[merged.length - 1];
    if (last && last.role === turn.role && !turn.images?.length && !last.images?.length) {
      last.text = `${last.text}\n\n${text}`;
    } else {
      merged.push({
        role: turn.role,
        text,
        images: turn.images?.length ? turn.images : undefined,
      });
    }
  }
  const events: EventBody[] = [];
  for (const t of merged) {
    let images = undefined as ReturnType<typeof saveImages>["refs"] | undefined;
    if (t.images?.length) {
      try {
        images = saveImages(t.images.slice(0, 8)).refs;
      } catch {
        images = undefined;
      }
    }
    if (t.role === "user") {
      events.push({ type: "user.message", text: t.text, images });
    } else {
      let text = t.text;
      if (images?.length) {
        text =
          `${text}\n\n${images.map((r) => `![${r.name}](/__rig/attachments/${r.id})`).join("\n")}`.trim();
      }
      events.push({ type: "assistant.text", text });
    }
  }
  return events;
}

function findClaudeFile(sessionId: string): string | null {
  const root = home(".claude", "projects");
  if (!existsDir(root)) return null;
  for (const enc of listDirs(root)) {
    const file = join(root, enc, `${sessionId}.jsonl`);
    if (existsFile(file)) return file;
  }
  return null;
}

/** Images nested inside tool_result content (Read screenshot, html_preview, etc.). */
function extractToolResultImages(content: unknown): ImageUpload[] {
  if (!Array.isArray(content)) return [];
  const out: ImageUpload[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: string; content?: unknown };
    if (b.type !== "tool_result") continue;
    out.push(...extractImages(b.content));
  }
  return out;
}

function loadClaude(sessionId: string): ChatTurn[] {
  const file = findClaudeFile(sessionId);
  if (!file) return [];
  const turns: ChatTurn[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.type !== "user" && obj.type !== "assistant") continue;
    const msg = (obj.message ?? obj) as { content?: unknown; role?: string };
    const content = msg.content;

    // Tool results: pull screenshot/media previews into the assistant stream (T3-style).
    if (obj.type === "user" && Array.isArray(content)) {
      const toolImages = extractToolResultImages(content);
      if (toolImages.length) {
        turns.push({ role: "assistant", text: "", images: toolImages });
      }
      const hasTool = content.some(
        (b) => b && typeof b === "object" && (b as { type?: string }).type === "tool_result",
      );
      if (hasTool || obj.toolUseResult != null || obj.isMeta === true || obj.isSidechain === true)
        continue;
      if (obj.sourceToolAssistantUUID) continue;
    }

    // Tool results / meta / sidechains are not real user chat turns.
    if (obj.type === "user") {
      if (obj.toolUseResult != null) continue;
      if (obj.isMeta === true) continue;
      if (obj.isSidechain === true) continue;
      if (obj.sourceToolAssistantUUID) continue;
    }

    const images = extractImages(content);
    const text = textBlocks(content);
    if (!text && !images.length) continue;
    turns.push({
      role: obj.type === "user" ? "user" : "assistant",
      text,
      images: images.length ? images : undefined,
    });
  }
  return turns;
}

function findCodexFile(sessionId: string): string | null {
  const root = home(".codex", "sessions");
  if (!existsDir(root)) return null;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const name of listDirs(dir)) stack.push(join(dir, name));
    for (const name of listFiles(dir)) {
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
      if (name.includes(sessionId)) return join(dir, name);
    }
  }
  // Fallback: scan meta lines (slower).
  const stack2 = [root];
  while (stack2.length) {
    const dir = stack2.pop()!;
    for (const name of listDirs(dir)) stack2.push(join(dir, name));
    for (const name of listFiles(dir)) {
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
      const file = join(dir, name);
      try {
        const head = readFileSync(file, "utf8").slice(0, 4000);
        if (head.includes(sessionId)) return file;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function loadCodex(sessionId: string): ChatTurn[] {
  const file = findCodexFile(sessionId);
  if (!file) return [];
  const turns: ChatTurn[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.type !== "response_item") continue;
    const payload = (obj.payload ?? {}) as Record<string, unknown>;
    if (payload.type !== "message") continue;
    const role = payload.role;
    if (role !== "user" && role !== "assistant") continue;
    const content = payload.content;
    let text = "";
    if (Array.isArray(content)) {
      text = content
        .map((c) => {
          if (!c || typeof c !== "object") return "";
          const t = (c as { type?: string; text?: string }).type;
          if (t === "input_text" || t === "output_text" || t === "text")
            return String((c as { text?: string }).text ?? "");
          return "";
        })
        .filter(Boolean)
        .join("\n");
    }
    text = text.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "").trim();
    if (!text) continue;
    turns.push({ role, text });
  }
  return turns;
}

function loadCursor(sessionId: string): ChatTurn[] {
  const root = home(".cursor", "chats");
  if (!existsDir(root)) return [];
  let dbPath: string | null = null;
  for (const bucket of listDirs(root)) {
    const candidate = join(root, bucket, sessionId, "store.db");
    if (existsFile(candidate)) {
      dbPath = candidate;
      break;
    }
  }
  if (!dbPath) return [];
  const turns: ChatTurn[] = [];
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare("SELECT data FROM blobs").all() as { data: unknown }[];
      for (const row of rows) {
        const raw =
          typeof row.data === "string"
            ? row.data
            : row.data instanceof Uint8Array || Buffer.isBuffer(row.data)
              ? Buffer.from(row.data).toString("utf8")
              : "";
        if (!raw.startsWith("{")) continue;
        try {
          const j = JSON.parse(raw) as { role?: string; content?: unknown };
          if (j.role !== "user" && j.role !== "assistant") continue;
          let text = contentText(j.content);
          if (j.role === "user") {
            const query = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/.exec(text);
            if (query?.[1]) text = query[1].trim();
            else {
              text = text
                .replace(/<user_info>[\s\S]*?<\/user_info>/g, "")
                .replace(/<agent_transcripts>[\s\S]*?<\/agent_transcripts>/g, "")
                .replace(/<rules>[\s\S]*?<\/rules>/g, "")
                .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, "")
                .trim();
            }
          } else {
            // Assistant content can be a typed array; drop reasoning-only empties.
            text = text.trim();
          }
          if (!text || isNoiseUser(text)) continue;
          if (text.length > 20_000 && text.includes("<user_rules")) continue;
          turns.push({ role: j.role, text });
        } catch {
          /* ignore non-json blobs */
        }
      }
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
  return turns;
}

function loadOpencode(sessionId: string): ChatTurn[] {
  const dbPath = home(".local", "share", "opencode", "opencode.db");
  if (!existsFile(dbPath)) return [];
  const turns: ChatTurn[] = [];
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const messages = db
        .prepare(`SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC`)
        .all(sessionId) as { id: string; data: string }[];
      const roleByMsg = new Map<string, "user" | "assistant">();
      for (const m of messages) {
        try {
          const j = JSON.parse(m.data) as { role?: string };
          if (j.role === "user" || j.role === "assistant") roleByMsg.set(m.id, j.role);
        } catch {
          /* ignore */
        }
      }
      const parts = db
        .prepare(`SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC`)
        .all(sessionId) as { message_id: string; data: string }[];
      for (const p of parts) {
        const role = roleByMsg.get(p.message_id);
        if (!role) continue;
        try {
          const j = JSON.parse(p.data) as { type?: string; text?: string };
          if (j.type !== "text" || !j.text?.trim()) continue;
          turns.push({ role, text: j.text });
        } catch {
          /* ignore */
        }
      }
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
  return turns;
}

function findGeminiFile(sessionId: string): string | null {
  const tmp = home(".gemini", "tmp");
  if (!existsDir(tmp)) return null;
  for (const slug of listDirs(tmp)) {
    const chats = join(tmp, slug, "chats");
    if (!existsDir(chats)) continue;
    for (const name of listFiles(chats)) {
      if (!name.endsWith(".jsonl")) continue;
      if (name.includes(sessionId) || name.includes(sessionId.slice(0, 8))) {
        return join(chats, name);
      }
      const file = join(chats, name);
      try {
        const head = readFileSync(file, "utf8").slice(0, 500);
        if (head.includes(sessionId)) return file;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function loadGemini(sessionId: string): ChatTurn[] {
  const file = findGeminiFile(sessionId);
  if (!file) return [];
  const turns: ChatTurn[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(obj.type || "");
    if (type === "user" || type === "gemini" || type === "model" || type === "assistant") {
      const text = contentText(obj.content ?? obj.text);
      if (!text || isNoiseUser(text)) continue;
      turns.push({
        role: type === "user" ? "user" : "assistant",
        text,
      });
    }
  }
  return turns;
}

function t3AttachmentUploads(attachments: unknown): ImageUpload[] {
  if (!Array.isArray(attachments)) return [];
  const dir = home(".t3", "userdata", "attachments");
  const out: ImageUpload[] = [];
  for (const a of attachments) {
    if (!a || typeof a !== "object") continue;
    const att = a as { type?: string; id?: string; name?: string; mimeType?: string };
    if (att.type && att.type !== "image") continue;
    if (!att.id) continue;
    const mime = att.mimeType ?? "image/png";
    const mediaType = MEDIA[mime];
    if (!mediaType) continue;
    const ext = mediaType === "image/svg+xml" ? "svg" : mediaType.split("/")[1];
    const candidates = [
      join(dir, `${att.id}.${ext}`),
      join(dir, `${att.id}.png`),
      join(dir, att.id),
    ];
    for (const file of candidates) {
      if (!existsFile(file)) continue;
      try {
        out.push({
          name: att.name || `t3.${ext}`,
          mediaType,
          data: readFileSync(file).toString("base64"),
        });
        break;
      } catch {
        /* try next */
      }
    }
  }
  return out;
}

function loadT3(sessionId: string): ChatTurn[] {
  const dbPath = home(".t3", "userdata", "statev2.sqlite");
  if (!existsFile(dbPath)) return [];
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      // Match Claude resume id in provider_session_runtime.
      const rows = db
        .prepare(`SELECT thread_id, resume_cursor_json FROM provider_session_runtime`)
        .all() as { thread_id: string; resume_cursor_json: string | null }[];
      let threadId: string | null = null;
      for (const r of rows) {
        if (!r.resume_cursor_json) continue;
        try {
          const j = JSON.parse(r.resume_cursor_json) as { resume?: string };
          if (j.resume === sessionId) {
            threadId = r.thread_id;
            break;
          }
        } catch {
          /* ignore */
        }
      }
      // Also: Claude session file may be under a T3 cwd; fall back to Claude loader.
      if (!threadId) return loadClaude(sessionId);

      const turns: ChatTurn[] = [];

      // Prefer v2 payloads — they carry attachments.
      try {
        const v2 = db
          .prepare(
            `SELECT payload_json FROM orchestration_v2_projection_messages
             WHERE thread_id = ?
             ORDER BY created_at ASC`,
          )
          .all(threadId) as { payload_json: string | null }[];
        for (const row of v2) {
          if (!row.payload_json) continue;
          try {
            const j = JSON.parse(row.payload_json) as {
              role?: string;
              text?: string;
              attachments?: unknown;
            };
            if (j.role !== "user" && j.role !== "assistant") continue;
            const images = t3AttachmentUploads(j.attachments);
            const text = (j.text ?? "").trim();
            if (!text && !images.length) continue;
            turns.push({
              role: j.role,
              text,
              images: images.length ? images : undefined,
            });
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* table may be missing */
      }

      if (turns.length) return turns;

      const msgs = db
        .prepare(
          `SELECT role, text, attachments_json FROM projection_thread_messages
           WHERE thread_id = ? AND role IN ('user','assistant')
           ORDER BY created_at ASC`,
        )
        .all(threadId) as { role: string; text: string | null; attachments_json: string | null }[];
      return msgs
        .map((m) => {
          let attachments: unknown = [];
          try {
            attachments = m.attachments_json ? JSON.parse(m.attachments_json) : [];
          } catch {
            attachments = [];
          }
          const images = t3AttachmentUploads(attachments);
          return {
            role: m.role === "user" ? ("user" as const) : ("assistant" as const),
            text: m.text ?? "",
            images: images.length ? images : undefined,
          };
        })
        .filter((m) => m.text.trim() || m.images?.length);
    } finally {
      db.close();
    }
  } catch {
    return loadClaude(sessionId);
  }
}

/** Load UI history events for a foreign session (user/assistant text only). */
export function loadImportedHistory(source: SyncSource, sessionId: string | null): EventBody[] {
  if (!sessionId) return [];
  let turns: ChatTurn[] = [];
  switch (source) {
    case "claude":
      turns = loadClaude(sessionId);
      break;
    case "codex":
      turns = loadCodex(sessionId);
      break;
    case "cursor":
      turns = loadCursor(sessionId) || [];
      break;
    case "opencode":
      turns = loadOpencode(sessionId);
      break;
    case "gemini":
      turns = loadGemini(sessionId);
      break;
    case "t3":
      turns = loadT3(sessionId);
      // T3 often uses Claude under the hood — merge Claude if T3 DB had little.
      if (turns.length < 2) {
        const claude = loadClaude(sessionId);
        if (claude.length > turns.length) turns = claude;
      }
      break;
  }
  return toEvents(turns);
}

/** Human label for Sync UI / notices. */
export function historyCountLabel(events: EventBody[]): string {
  const n = events.filter((e) => e.type === "user.message" || e.type === "assistant.text").length;
  if (!n) return "no messages found";
  return `${n} message${n === 1 ? "" : "s"}`;
}
