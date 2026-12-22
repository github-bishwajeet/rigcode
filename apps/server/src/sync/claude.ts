import { join } from "node:path";
import { isNoiseUser } from "./history.js";
import type { DiscoveredSession } from "./types.js";
import {
  clip,
  contentText,
  existsDir,
  forEachJsonlLine,
  home,
  listDirs,
  listFiles,
  mtimeMs,
} from "./util.js";

/** Scan Claude Code sessions under ~/.claude/projects. */
export function scanClaude(): DiscoveredSession[] {
  const root = home(".claude", "projects");
  if (!existsDir(root)) return [];
  const out: DiscoveredSession[] = [];

  for (const enc of listDirs(root)) {
    const dir = join(root, enc);
    for (const name of listFiles(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const sessionId = name.slice(0, -".jsonl".length);
      if (!sessionId) continue;
      const file = join(dir, name);
      let cwd = "";
      let title = "";
      let preview: string | null = null;
      let updatedAt = mtimeMs(file);

      forEachJsonlLine(file, (obj) => {
        if (typeof obj.cwd === "string" && obj.cwd && !cwd) cwd = obj.cwd;
        if (typeof obj.timestamp === "string") {
          const t = Date.parse(obj.timestamp);
          if (Number.isFinite(t)) updatedAt = Math.max(updatedAt, t);
        }
        // The first thing the user typed: not meta lines (command caveats, hooks), command
        // output or tool results.
        if (obj.type === "user" && !title && obj.isMeta !== true) {
          const msg = obj.message as { content?: unknown } | undefined;
          const raw = msg?.content ?? obj.content;
          const toolResult =
            Array.isArray(raw) &&
            raw.some((b) => (b as { type?: unknown } | null)?.type === "tool_result");
          const text = toolResult ? "" : contentText(raw);
          if (text && !isNoiseUser(text)) {
            title = clip(text, 72);
            preview = clip(text, 120);
          }
        }
        // Keep scanning a bit for cwd if the first user line lacked it.
        return !(cwd && title);
      });

      if (!cwd) continue;
      out.push({
        source: "claude",
        sessionId,
        provider: "claude",
        cwd,
        title: title || `Claude session ${sessionId.slice(0, 8)}`,
        preview,
        updatedAt,
        pathExists: existsDir(cwd),
      });
    }
  }
  return out;
}
