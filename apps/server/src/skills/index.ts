/**
 * Skills: Rig's reviewed list of Agent Skills (folders with a SKILL.md, agentskills.io), installed
 * where each agent looks for them so the agent picks them up by itself.
 *
 * - Every skill is pinned to a reviewed commit, with a fingerprint for each file (catalog.ts, made
 *   by scripts/skills-pin.mjs). Rig downloads exactly those files from GitHub and refuses the lot if
 *   any file differs.
 * - "All projects": copied into the agents' skill folders in the home folder. "This project":
 *   copied into the project's own skill folders, so it's saved in the repo for teammates too.
 * - Rig only ever changes folders it put there itself (they carry a .rig-skill.json). A folder of
 *   the same name that the user made is left alone and reported.
 * - Agents that don't read skill folders get a short list of the skills that are on (name, when to
 *   use it, where its SKILL.md is) once per conversation; see skillsNote().
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, normalize, sep } from "node:path";
import type { ProviderId, SkillInfo, SkillsResult } from "@rigcode/contracts";
import { CATALOG } from "./catalog.js";
import type { CatalogSkill } from "./types.js";

/**
 * Where agents find skills. Claude Code reads only .claude/skills; Codex, Gemini, Cursor, OpenCode,
 * Kiro, Pi, Grok and Antigravity all read the shared .agents/skills (checked against each one's
 * docs and code, December 2026).
 */
export const USER_SKILL_DIRS = [".claude/skills", ".agents/skills"];
export const PROJECT_SKILL_DIRS = [".claude/skills", ".agents/skills"];
/**
 * Agents confirmed to find skills in those folders by themselves. The rest (Grok, whose project
 * folder is .grok/skills; Antigravity's terminal app, not confirmed; fx and Muse) get skillsNote().
 */
export const NATIVE_SKILLS: ReadonlySet<ProviderId> = new Set([
  "claude",
  "codex",
  "gemini",
  "cursor",
  "opencode",
  "kiro",
  "pi",
]);

const MARKER = ".rig-skill.json";
type Marker = { id: string; version: string; by: "Rig" };

/** One fingerprint for a skill's whole reviewed version. */
export function versionOf(skill: CatalogSkill): string {
  const h = createHash("sha256");
  h.update(`${skill.repo}@${skill.commit}/${skill.path}\n`);
  for (const f of skill.files)
    h.update(`${f.path} ${f.size} ${f.sha256}${f.executable ? " x" : ""}\n`);
  return h.digest("hex").slice(0, 16);
}

/** A file path from the catalog, refused if it could leave the skill's folder. */
function safeRel(rel: string): string {
  const n = normalize(rel);
  if (
    !rel ||
    n.startsWith("..") ||
    n.startsWith(sep) ||
    /^[A-Za-z]:/.test(n) ||
    n.includes(`..${sep}`)
  )
    throw new Error(`Unsafe file path in skill: ${rel}`);
  return n;
}

function readMarker(dir: string): Marker | null {
  try {
    const m = JSON.parse(readFileSync(join(dir, MARKER), "utf8")) as Marker;
    return m && m.by === "Rig" && typeof m.id === "string" ? m : null;
  } catch {
    return null;
  }
}

type Fetcher = (url: string) => Promise<Buffer>;

const defaultFetch: Fetcher = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};

export type SkillsOptions = {
  /** Where Rig keeps its verified copies (inside Rig's data folder). */
  storeDir: string;
  /** The home folder whose agent skill folders get "all projects" skills. */
  home?: string;
  catalog?: CatalogSkill[];
  fetchFile?: Fetcher;
};

export class Skills {
  private readonly store: string;
  private readonly home: string;
  readonly catalog: CatalogSkill[];
  private readonly fetchFile: Fetcher;
  private readonly statePath: string;
  /** Downloads in progress, so two requests for one skill share it. */
  private readonly pending = new Map<string, Promise<string>>();

  constructor(opts: SkillsOptions) {
    this.store = opts.storeDir;
    this.home = opts.home ?? homedir();
    this.catalog = opts.catalog ?? CATALOG;
    this.fetchFile = opts.fetchFile ?? defaultFetch;
    this.statePath = join(this.store, "state.json");
  }

  private skill(id: string): CatalogSkill {
    const s = this.catalog.find((x) => x.id === id);
    if (!s) throw new Error(`Rig doesn't know a skill called ${id}`);
    return s;
  }

  /** Ids on for all projects. */
  globalIds(): string[] {
    try {
      const ids = (JSON.parse(readFileSync(this.statePath, "utf8")) as { global?: unknown }).global;
      return Array.isArray(ids) ? ids.filter((i) => this.catalog.some((s) => s.id === i)) : [];
    } catch {
      return [];
    }
  }

  private saveGlobal(ids: string[]) {
    mkdirSync(this.store, { recursive: true });
    writeFileSync(this.statePath, JSON.stringify({ global: [...new Set(ids)].sort() }, null, 2));
  }

  /** Ids on for this project: the folders Rig put in its skill folders. */
  projectIds(project: string): { id: string; outdated: boolean }[] {
    const out = new Map<string, boolean>();
    for (const s of this.catalog)
      for (const d of PROJECT_SKILL_DIRS) {
        const m = readMarker(join(project, d, s.name));
        if (m?.id === s.id) out.set(s.id, (out.get(s.id) ?? false) || m.version !== versionOf(s));
      }
    return [...out].map(([id, outdated]) => ({ id, outdated }));
  }

  /** The verified copy of a skill in Rig's store, downloading it if needed. */
  ensureStored(skill: CatalogSkill): Promise<string> {
    const version = versionOf(skill);
    const dir = join(this.store, "store", `${skill.id}-${version}`);
    if (existsSync(join(dir, MARKER))) return Promise.resolve(dir);
    const running = this.pending.get(dir);
    if (running) return running;
    const job = this.download(skill, version, dir).finally(() => this.pending.delete(dir));
    this.pending.set(dir, job);
    return job;
  }

  private async download(skill: CatalogSkill, version: string, dir: string): Promise<string> {
    const tmp = `${dir}.part-${process.pid}-${Date.now()}`;
    rmSync(tmp, { recursive: true, force: true });
    try {
      const queue = [...skill.files];
      const worker = async () => {
        for (let f = queue.shift(); f; f = queue.shift()) {
          const rel = safeRel(f.path);
          const url = `https://raw.githubusercontent.com/${skill.repo}/${skill.commit}/${skill.path}/${f.path
            .split("/")
            .map(encodeURIComponent)
            .join("/")}`;
          let body: Buffer;
          try {
            body = await this.fetchFile(url);
          } catch (e) {
            throw new Error(
              `Couldn't download ${skill.title} from GitHub (${e instanceof Error ? e.message : e})`,
            );
          }
          const sum = createHash("sha256").update(body).digest("hex");
          if (body.length !== f.size || sum !== f.sha256)
            throw new Error(
              `${skill.title} on GitHub doesn't match the version Rig reviewed (${f.path}), so it wasn't installed`,
            );
          const target = join(tmp, rel);
          mkdirSync(join(target, ".."), { recursive: true });
          writeFileSync(target, body, { mode: f.executable ? 0o755 : 0o644 });
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      writeFileSync(
        join(tmp, MARKER),
        `${JSON.stringify({ id: skill.id, version, by: "Rig" } satisfies Marker, null, 2)}\n`,
      );
      rmSync(dir, { recursive: true, force: true });
      renameSync(tmp, dir);
      return dir;
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  }

  /**
   * Puts the stored copy at `parent/<name>`, replacing an older copy Rig made. Returns a problem in
   * plain words when a folder of that name isn't Rig's.
   */
  private place(stored: string, skill: CatalogSkill, parent: string): string | null {
    const dest = join(parent, skill.name);
    const mine = readMarker(dest);
    if (existsSync(dest) && mine?.id !== skill.id)
      return `${dest} already exists and isn't from Rig, so Rig left it alone`;
    if (mine?.version === versionOf(skill)) return null;
    mkdirSync(parent, { recursive: true });
    const tmp = `${dest}.rig-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    cpSync(stored, tmp, { recursive: true });
    rmSync(dest, { recursive: true, force: true });
    renameSync(tmp, dest);
    return null;
  }

  /** Removes `parent/<name>` only if Rig put it there. */
  private unplace(skill: CatalogSkill, parent: string) {
    const dest = join(parent, skill.name);
    if (readMarker(dest)?.id === skill.id) rmSync(dest, { recursive: true, force: true });
  }

  async set(id: string, on: boolean, project?: string): Promise<string[]> {
    const skill = this.skill(id);
    const parents = project
      ? PROJECT_SKILL_DIRS.map((d) => join(project, d))
      : USER_SKILL_DIRS.map((d) => join(this.home, d));
    const problems: string[] = [];
    if (on) {
      const stored = await this.ensureStored(skill);
      for (const p of parents) {
        const problem = this.place(stored, skill, p);
        if (problem) problems.push(problem);
      }
      if (problems.length === parents.length) {
        for (const p of parents) this.unplace(skill, p);
        throw new Error(problems[0]);
      }
    } else for (const p of parents) this.unplace(skill, p);
    if (!project) {
      const ids = this.globalIds().filter((i) => i !== id);
      this.saveGlobal(on ? [...ids, id] : ids);
    }
    return problems;
  }

  /** After a Rig update: bring "all projects" skills to the versions this Rig reviewed. */
  async refreshGlobal(): Promise<string[]> {
    const problems: string[] = [];
    for (const id of this.globalIds()) {
      try {
        problems.push(...(await this.set(id, true)));
      } catch (e) {
        problems.push(e instanceof Error ? e.message : String(e));
      }
    }
    return problems;
  }

  /** Brings a project's skills to this Rig's versions. */
  async updateProject(project: string): Promise<string[]> {
    const problems: string[] = [];
    for (const { id, outdated } of this.projectIds(project))
      if (outdated) problems.push(...(await this.set(id, true, project)));
    return problems;
  }

  list(project?: string, problems: string[] = []): SkillsResult {
    const global = new Set(this.globalIds());
    const local = project ? new Map(this.projectIds(project).map((p) => [p.id, p.outdated])) : null;
    const skills: SkillInfo[] = this.catalog.map((s) => ({
      id: s.id,
      title: s.title,
      summary: s.summary,
      category: s.category,
      publisher: s.publisher,
      sourceUrl: `https://github.com/${s.repo}/tree/${s.commit}/${s.path}`,
      license: s.license,
      scripts: s.scripts,
      needs: s.needs,
      note: s.note,
      global: global.has(s.id),
      project: local ? local.has(s.id) : null,
      projectOutdated: local?.get(s.id) || undefined,
    }));
    return { skills, problems };
  }

  /**
   * For agents that don't read skill folders: the skills that are on, and where each one's
   * instructions are. Null when there are none.
   */
  note(project: string | undefined): string | null {
    const rows: string[] = [];
    const seen = new Set<string>();
    if (project)
      for (const { id } of this.projectIds(project)) {
        const s = this.skill(id);
        const dir = PROJECT_SKILL_DIRS.map((d) => join(project, d, s.name)).find((d) =>
          existsSync(join(d, "SKILL.md")),
        );
        if (dir) {
          seen.add(id);
          rows.push(`- ${s.name}: ${s.description}\n  Instructions: ${join(dir, "SKILL.md")}`);
        }
      }
    for (const id of this.globalIds()) {
      if (seen.has(id)) continue;
      const s = this.skill(id);
      const dir = USER_SKILL_DIRS.map((d) => join(this.home, d, s.name)).find((d) =>
        existsSync(join(d, "SKILL.md")),
      );
      if (dir) rows.push(`- ${s.name}: ${s.description}\n  Instructions: ${join(dir, "SKILL.md")}`);
    }
    if (!rows.length) return null;
    return `Skills the user turned on in Rig. When a task matches one, read its instructions file first and follow it; paths in it are relative to that file's folder. Skip the ones that don't apply.\n\n${rows.join("\n")}`;
  }
}
