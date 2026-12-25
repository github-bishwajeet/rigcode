import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Every skill an agent in a folder can use, for `$` in the composer: the project's own and the
 * user's personal ones, in the folders Claude Code, Codex and the shared Agent Skills layout read.
 * Rig's reviewed skills are installed into these same folders, so they show up here too.
 */
export const SKILL_FOLDERS = [".claude/skills", ".agents/skills", ".codex/skills"];

export type AvailableSkill = {
  name: string;
  description: string;
  scope: "project" | "personal";
  /** The skill's SKILL.md. */
  path: string;
};

const MAX_SKILLS = 300;
const MAX_SKILL_MD = 256 * 1024;

/** `name` and `description` from a SKILL.md's front matter (folded and quoted values too). */
export function skillFrontMatter(text: string): { name?: string; description?: string } {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const lines = (m[1] ?? "").split(/\r?\n/);
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(lines[i] ?? "");
    if (!kv) continue;
    const key = (kv[1] ?? "").toLowerCase();
    if (key !== "name" && key !== "description") continue;
    let value = (kv[2] ?? "").trim();
    if (value === "" || /^[>|][+-]?$/.test(value)) {
      const more: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1] ?? ""))
        more.push((lines[++i] ?? "").trim());
      value = more.join(" ");
    }
    out[key] = value.replace(/^(["'])([\s\S]*)\1$/, "$2").trim();
  }
  return out;
}

function skillsIn(root: string, scope: AvailableSkill["scope"], into: Map<string, AvailableSkill>) {
  for (const folder of SKILL_FOLDERS) {
    const dir = join(root, folder);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (into.size >= MAX_SKILLS) return;
      if (entry.startsWith(".")) continue;
      const path = join(dir, entry, "SKILL.md");
      try {
        // statSync follows links: installed skills are often linked folders.
        const st = statSync(path);
        if (!st.isFile() || st.size > MAX_SKILL_MD) continue;
        const meta = skillFrontMatter(readFileSync(path, "utf8"));
        const name = (meta.name || entry).trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) continue;
        const key = name.toLowerCase();
        if (into.has(key)) continue; // the project's own wins over a personal one of the same name
        into.set(key, { name, description: meta.description ?? "", scope, path });
      } catch {
        /* unreadable or not a skill folder */
      }
    }
  }
}

const cache = new Map<string, { at: number; skills: AvailableSkill[] }>();

/** Skills for an agent working in `cwd`: the project's first, then the user's own. */
export function availableSkills(cwd: string, home: string): AvailableSkill[] {
  const key = `${cwd}\0${home}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 10_000) return hit.skills;
  const found = new Map<string, AvailableSkill>();
  if (existsSync(cwd)) skillsIn(cwd, "project", found);
  if (home && home !== cwd) skillsIn(home, "personal", found);
  const skills = [...found.values()];
  cache.set(key, { at: Date.now(), skills });
  return skills;
}

/**
 * What the agent is told about skills the user asked for by name (`$name`). Codex knows `$`
 * itself, but a skill can live in a folder only another agent reads, so every agent gets the
 * paths. Empty when the message names none.
 */
export function skillMentionsNote(text: string, skills: AvailableSkill[]): string {
  if (!skills.length || !text.includes("$")) return "";
  const byName = new Map(skills.map((s) => [s.name.toLowerCase(), s]));
  const asked = new Map<string, AvailableSkill>();
  for (const m of text.matchAll(/(?:^|\s)\$([A-Za-z0-9][A-Za-z0-9._-]*)/g)) {
    const name = (m[1] ?? "").replace(/[.]+$/, "").toLowerCase();
    const s = byName.get(name);
    if (s) asked.set(s.name, s);
  }
  if (!asked.size) return "";
  const rows = [...asked.values()].map((s) => `- $${s.name}: ${s.path}`);
  return `\n\nSkills asked for by name. Read each one's SKILL.md first and follow it; paths in it are relative to its folder:\n${rows.join("\n")}`;
}
