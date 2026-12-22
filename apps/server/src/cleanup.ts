/**
 * Clean up: finds disk space that can be freed without losing work, and removes only what the
 * user picks. Worktrees of finished threads (their branches stay), gitignored build output and
 * dependencies in Rig's projects, package manager, Xcode and app caches, old installers, what
 * Docker can prune, emulators, old agent versions, the Trash and local models. It also lists the
 * biggest files, which are never selected for you and go to the Trash. It never touches anything
 * outside the home folder, Rig's data folder or Rig's projects, and re-checks every path before
 * removing it.
 */
import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
} from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  CleanupFileKind,
  CleanupGroup,
  CleanupItem,
  CleanupResult,
  CleanupScan,
} from "@rigcode/contracts";

const run = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;
const MB = 1024 ** 2;
/** Projects untouched this long have their dependencies and build output selected by default. */
export const IDLE_DAYS = 14;
/** Items smaller than this aren't worth a row. */
const MIN_BYTES = 20 * MB;

export interface CleanupProject {
  id: string;
  name: string;
  path: string;
  /** Last thread activity in Rig for this project, if any. */
  lastUsedAt: number | null;
}

export interface CleanupWorktree {
  path: string;
  branch: string;
  threadTitle: string;
  archived: boolean;
  lastUsedAt: number;
}

export interface CleanupModel {
  id: string;
  sizeBytes: number;
}

export interface CleanupDeps {
  home?: string;
  dataDir: string;
  worktreeRoot: string;
  projects: () => CleanupProject[];
  /** Worktrees of threads that still exist. */
  worktrees: () => CleanupWorktree[];
  /** Folders an agent is working in right now. */
  busyPaths: () => string[];
  models?: () => Promise<CleanupModel[]>;
  removeModel?: (id: string) => Promise<void>;
  /** Folders Rig itself runs from, never removed (a dev checkout's node_modules, say). */
  ownPaths?: string[];
  platform?: NodeJS.Platform;
  now?: () => number;
}

/** How to remove an item, kept on the server so the UI can only refer to it by id. */
type Action =
  | { kind: "paths"; paths: string[] }
  | { kind: "children"; dir: string }
  | { kind: "worktree"; path: string }
  | { kind: "model"; id: string }
  /** Moved to the Trash, so it can be put back. */
  | { kind: "trash"; paths: string[] }
  /** Docker's own prune commands: unused images, stopped containers, build cache. */
  | { kind: "docker"; bin: string };

type Found = CleanupItem & { action: Action };

/** Folder names that are always rebuilt by a tool: dependencies and build output. */
const DEPENDENCY_DIRS = new Set(["node_modules", ".venv", "venv", "Pods", "vendor"]);
const BUILD_DIRS = new Set([
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".parcel-cache",
  ".expo",
  ".angular",
  ".docusaurus",
  ".output",
  ".vercel",
  ".wrangler",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".gradle",
  ".cxx",
  "DerivedData",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
]);
const SKIP_DIRS = new Set([".git", ".hg", ".svn"]);
const MAX_DEPTH = 5;

/** Well-known caches that their tools refill on the next install or build. */
function cacheDirs(home: string, platform: NodeJS.Platform) {
  const mac = platform === "darwin";
  const lib = (p: string) => join(home, "Library", p);
  const xdg = process.env.XDG_CACHE_HOME || join(home, ".cache");
  const local = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const caches = mac ? lib("Caches") : platform === "win32" ? local : xdg;
  const list: { name: string; path: string; safe: boolean; detail: string }[] = [
    {
      name: "npm cache",
      path: platform === "win32" ? join(local, "npm-cache") : join(home, ".npm", "_cacache"),
      safe: true,
      detail: "Packages npm downloaded before. npm downloads them again when it needs them.",
    },
    {
      name: "Bun cache",
      path: join(home, ".bun", "install", "cache"),
      safe: true,
      detail: "Packages Bun downloaded before. Bun downloads them again when it needs them.",
    },
    {
      name: "Yarn cache",
      path: mac ? lib("Caches/Yarn") : join(caches, "yarn"),
      safe: true,
      detail: "Packages Yarn downloaded before. Yarn downloads them again when it needs them.",
    },
    {
      name: "pnpm store",
      path: mac
        ? lib("pnpm/store")
        : platform === "win32"
          ? join(local, "pnpm", "store")
          : join(home, ".local", "share", "pnpm", "store"),
      safe: false,
      detail:
        "Packages pnpm shares between projects. Projects keep working; the next install downloads them again.",
    },
    {
      name: "pip cache",
      path: mac ? lib("Caches/pip") : join(caches, "pip"),
      safe: true,
      detail: "Python packages pip downloaded before.",
    },
    {
      name: "uv cache",
      path: mac ? join(home, ".cache", "uv") : join(caches, "uv"),
      safe: true,
      detail: "Python packages uv downloaded before.",
    },
    {
      name: "Go build cache",
      path: mac ? lib("Caches/go-build") : join(caches, "go-build"),
      safe: true,
      detail: "Compiled Go packages. Go rebuilds them on the next build.",
    },
    {
      name: "Cargo download cache",
      path: join(home, ".cargo", "registry", "cache"),
      safe: true,
      detail: "Rust crates Cargo downloaded before.",
    },
    {
      name: "Gradle caches",
      path: join(home, ".gradle", "caches"),
      safe: true,
      detail: "Android and Java build caches. The next Gradle build downloads what it needs.",
    },
    {
      name: "Playwright browsers",
      path: mac ? lib("Caches/ms-playwright") : join(caches, "ms-playwright"),
      safe: false,
      detail: "Browsers for Playwright tests. Run `npx playwright install` to get them back.",
    },
    {
      name: "Electron downloads",
      path: join(caches, "electron"),
      safe: true,
      detail: "Electron builds downloaded for apps you built.",
    },
    {
      name: "electron-builder cache",
      path: join(caches, "electron-builder"),
      safe: true,
      detail: "Tools electron-builder downloaded to package apps.",
    },
  ];
  if (mac)
    list.push(
      {
        name: "Homebrew downloads",
        path: lib("Caches/Homebrew"),
        safe: true,
        detail: "Installers Homebrew already used. Installed apps aren't affected.",
      },
      {
        name: "CocoaPods cache",
        path: lib("Caches/CocoaPods"),
        safe: true,
        detail: "Pods downloaded before. `pod install` downloads them again.",
      },
      {
        name: "Xcode DerivedData",
        path: lib("Developer/Xcode/DerivedData"),
        safe: true,
        detail: "Xcode's build output and indexes. Xcode rebuilds them; the first build is slower.",
      },
      {
        name: "Xcode device support",
        path: lib("Developer/Xcode/iOS DeviceSupport"),
        safe: false,
        detail:
          "Debug files for iPhones you connected. Xcode copies them again the next time you connect one.",
      },
      {
        name: "Simulator caches",
        path: lib("Developer/CoreSimulator/Caches"),
        safe: true,
        detail: "Caches of the iOS simulators. Your simulators and their apps stay.",
      },
    );
  return list;
}

/**
 * Folders Chromium and Electron apps fill with caches they rebuild: the browser cache, compiled
 * code, GPU shaders, service worker caches, downloaded components and logs. Profiles, history,
 * cookies, settings and extensions are never in these.
 */
const APP_CACHE_DIRS = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "CachedData",
  "CachedExtensionVSIXs",
  "DawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GrShaderCache",
  "ShaderCache",
  "GraphiteDawnCache",
  "component_crx_cache",
  "crx_cache",
  "logs",
  "Crashpad",
]);
const SERVICE_WORKER_CACHES = new Set(["CacheStorage", "ScriptCache"]);
/** Never walked into: user data that only looks like it could hold caches. */
const APP_SKIP = new Set([
  "node_modules",
  "globalStorage",
  "workspaceStorage",
  "History",
  "IndexedDB",
  "Local Storage",
  "Session Storage",
  "databases",
  "Extensions",
  "extensions",
]);

/** Installers people download and forget once the app is installed. */
const INSTALLER_EXT = new Set([
  ".dmg",
  ".pkg",
  ".mpkg",
  ".iso",
  ".xip",
  ".exe",
  ".msi",
  ".appimage",
  ".deb",
  ".rpm",
  ".apk",
  ".aab",
  ".snap",
]);

const KINDS: Record<string, CleanupFileKind> = {};
for (const [kind, exts] of Object.entries({
  video: "mp4 mov m4v mkv avi webm wmv flv mts m2ts prores braw r3d",
  image: "jpg jpeg png heic heif gif tif tiff raw cr2 cr3 nef arw dng psd psb webp exr",
  audio: "mp3 wav aif aiff flac m4a aac ogg caf",
  archive: "zip rar 7z tar gz tgz bz2 xz zst",
  "disk-image": "dmg iso img vmdk vdi qcow2 vhd vhdx sparseimage sparsebundle xip pkg",
  document: "pdf doc docx ppt pptx key pages numbers xls xlsx epub",
  data: "json jsonl ndjson bson csv tsv sql sqlite sqlite3 db parquet log",
}))
  for (const e of exts.split(" ")) KINDS[`.${e}`] = kind as CleanupFileKind;

export function fileKind(path: string): CleanupFileKind {
  return KINDS[extname(path).toLowerCase()] ?? "other";
}

/** Files at least this big show under Largest files. */
const BIG_FILE = 100 * MB;

/** "com.tinyspeck.slackmacgap" → "slackmacgap", "@granoladesktop-updater" → "granoladesktop-updater". */
function appName(dir: string): string {
  const n = dir.replace(/^@/, "");
  const parts = n.split(".");
  if (parts.length >= 3 && /^(com|org|io|net|dev|app|co|ai)$/.test(parts[0] ?? ""))
    return parts.slice(2).join(".");
  return n;
}

/** Docker's sizes ("9.12GB", "512.3MB", "0B") in bytes. Exported for tests. */
export function dockerBytes(text: string): number {
  const m = /([\d.]+)\s*([kKMGT]?)B/.exec(text);
  if (!m) return 0;
  const mult = { "": 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12 }[m[2] ?? ""] ?? 1;
  return Math.round(Number(m[1]) * mult);
}

/** Size of a folder in bytes: `du` where it exists (fast), a walk otherwise. */
export async function sizeOf(path: string, platform = process.platform): Promise<number> {
  if (platform !== "win32") {
    try {
      const { stdout } = await run("du", ["-sk", path], { timeout: 60_000, maxBuffer: MB });
      const kb = Number(stdout.trim().split(/\s+/)[0]);
      if (Number.isFinite(kb)) return kb * 1024;
    } catch (err) {
      // du still prints a total when some files can't be read.
      const out = (err as { stdout?: string }).stdout ?? "";
      const kb = Number(out.trim().split("\n").pop()?.split(/\s+/)[0]);
      if (Number.isFinite(kb) && kb > 0) return kb * 1024;
    }
  }
  return walkSize(path);
}

function walkSize(path: string): number {
  let total = 0;
  const stack = [path];
  let budget = 400_000;
  while (stack.length && budget-- > 0) {
    const dir = stack.pop() as string;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile())
        try {
          total += lstatSync(p).size;
        } catch {}
    }
  }
  return total;
}

/** Runs `fn` over `items` with at most `n` at a time. */
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k] as T);
      }
    }),
  );
  return out;
}

const isDir = (p: string) => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Resolves symlinks, also for paths that don't exist yet (through their nearest parent). */
const real = (p: string): string => {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(real(parent), basename(abs));
  }
};

/** True when `child` is `parent` or inside it. */
export function within(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && !r.startsWith(sep) && !/^[a-z]:/i.test(r));
}

/** Dependency and build folders in a project, without descending into them. */
export function findJunk(root: string): { deps: string[]; build: string[] } {
  const deps: string[] = [];
  const build: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
      const p = join(dir, e.name);
      if (DEPENDENCY_DIRS.has(e.name)) deps.push(p);
      else if (BUILD_DIRS.has(e.name)) build.push(p);
      else if (depth < MAX_DEPTH) walk(p, depth + 1);
    }
  };
  walk(root, 0);
  return { deps, build };
}

/** Keeps only folders Git ignores, so source folders that happen to be called `build` stay. */
async function ignoredOnly(repo: string, paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  if (!existsSync(join(repo, ".git"))) {
    // Not a Git repo: only folders that can't be anything but generated.
    return paths.filter((p) => ["node_modules", ".next", ".turbo", ".venv"].includes(basename(p)));
  }
  try {
    const rels = paths.map((p) => relative(repo, p));
    const { stdout } = await run("git", ["-C", repo, "check-ignore", "--", ...rels], {
      timeout: 15_000,
      maxBuffer: 4 * MB,
    });
    const ignored = new Set(stdout.split("\n").filter(Boolean));
    return paths.filter((p) => ignored.has(relative(repo, p)));
  } catch (err) {
    // Exit code 1 means none of them are ignored.
    const out = (err as { stdout?: string }).stdout ?? "";
    const ignored = new Set(out.split("\n").filter(Boolean));
    return paths.filter((p) => ignored.has(relative(repo, p)));
  }
}

/** Uncommitted changes in a worktree, or null when Git can't tell. */
async function dirtyCount(path: string): Promise<number | null> {
  try {
    const { stdout } = await run("git", ["-C", path, "status", "--porcelain"], {
      timeout: 15_000,
      maxBuffer: 8 * MB,
    });
    return stdout.split("\n").filter(Boolean).length;
  } catch {
    return null;
  }
}

/** The main repository a worktree belongs to, from its `.git` file. */
function worktreeRepo(path: string): string | null {
  try {
    const m = readFileSync(join(path, ".git"), "utf8").match(/^gitdir:\s*(.+)$/m);
    const gitdir = m?.[1]?.trim();
    if (!gitdir) return null;
    // <repo>/.git/worktrees/<name>
    return dirname(dirname(dirname(resolve(path, gitdir))));
  } catch {
    return null;
  }
}

const ago = (ms: number) => {
  const d = Math.floor(ms / DAY);
  return d <= 0 ? "today" : d === 1 ? "yesterday" : `${d} days ago`;
};

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

const NO_RECYCLE_BIN = "Rig can't use the Recycle Bin yet. Delete it in File Explorer.";

export class Cleanup {
  private last = new Map<string, Found>();
  private scanning: Promise<CleanupScan> | null = null;

  constructor(private deps: CleanupDeps) {}

  private get home() {
    return this.deps.home ?? homedir();
  }

  /** A folder from the environment, which only describes the real home folder. */
  private env(name: string): string | undefined {
    return this.deps.home ? undefined : process.env[name];
  }

  private get platform() {
    return this.deps.platform ?? process.platform;
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  /** Concurrent callers share one scan. */
  scan(): Promise<CleanupScan> {
    this.scanning ??= this.doScan().finally(() => {
      this.scanning = null;
    });
    return this.scanning;
  }

  private busy(path: string): string | null {
    const p = real(path);
    for (const b of this.deps.busyPaths())
      if (within(real(b), p) || within(p, real(b))) return "An agent is working here right now.";
    for (const own of this.deps.ownPaths ?? [])
      if (within(real(own), p) || within(p, real(own))) return "Rig is running from this folder.";
    return null;
  }

  private async doScan(): Promise<CleanupScan> {
    const procs = await this.processes();
    const found = (
      await Promise.all([
        this.worktrees(),
        this.projects(),
        this.caches(),
        this.appCaches(procs),
        this.installers(),
        this.docker(),
        this.emulators(procs),
        this.agentLeftovers(),
        this.trash(),
      ])
    ).flat();
    // Big files last, leaving out what another row already covers.
    const covered = found.flatMap((f) => f.paths).map(real);
    for (const f of await this.bigFiles(covered)) found.push(f);
    for (const m of await this.models()) found.push(m);
    const items = found
      .filter((f) => f.bytes >= MIN_BYTES || f.group === "models" || f.group === "files")
      .sort((a, b) => b.bytes - a.bytes);
    this.last = new Map(items.map((i) => [i.id, i]));
    return {
      at: this.now(),
      platform: this.platform,
      disk: this.disk(),
      items: items.map(({ action: _action, ...item }) => item),
    };
  }

  private disk() {
    try {
      const s = statfsSync(this.home);
      return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
    } catch {
      return { freeBytes: 0, totalBytes: 0 };
    }
  }

  /** Worktrees of archived threads and leftovers of deleted ones. Branches always stay. */
  private async worktrees(): Promise<Found[]> {
    const root = this.deps.worktreeRoot;
    // A worktree can belong to several threads (a branch shares its source's): in use if any is.
    const known = new Map<string, ReturnType<CleanupDeps["worktrees"]>[number]>();
    for (const w of this.deps.worktrees()) {
      const key = real(w.path);
      const seen = known.get(key);
      if (!seen || (seen.archived && !w.archived)) known.set(key, w);
    }
    let names: string[] = [];
    try {
      names = readdirSync(root).filter((n) => isDir(join(root, n)));
    } catch {
      return [];
    }
    const out = await pool(names, 4, async (name): Promise<Found | null> => {
      const path = join(root, name);
      const w = known.get(real(path));
      // Worktrees of threads still in the list are in use.
      if (w && !w.archived) return null;
      const [bytes, dirty] = await Promise.all([sizeOf(path, this.platform), dirtyCount(path)]);
      const changes =
        dirty === null
          ? " Git couldn't read it, so check it first."
          : dirty > 0
            ? ` It has ${plural(dirty, "uncommitted change")}, which would be lost.`
            : "";
      return {
        id: `worktree:${path}`,
        group: "rig",
        title: w ? `Worktree of “${w.threadTitle}”` : `Leftover worktree ${name}`,
        detail: w
          ? `The thread is archived. Its branch ${w.branch} stays, and Rig recreates the folder if you open the thread again.${changes}`
          : `Its thread was deleted, but the folder was kept. The branch stays in the repository.${changes}`,
        paths: [path],
        bytes,
        safe: dirty === 0,
        lastUsedAt: w?.lastUsedAt ?? null,
        blocked: this.busy(path),
        action: { kind: "worktree", path },
      };
    });
    return out.filter((f): f is Found => f !== null);
  }

  /** Gitignored dependencies and build output in Rig's projects. */
  private async projects(): Promise<Found[]> {
    const now = this.now();
    const out: Found[] = [];
    const projects = this.deps.projects().filter((p) => isDir(p.path));
    const scanned = await pool(projects, 3, async (p) => {
      const junk = findJunk(p.path);
      const [deps, build] = await Promise.all([
        ignoredOnly(p.path, junk.deps),
        ignoredOnly(p.path, junk.build),
      ]);
      const sizes = await pool([...deps, ...build], 4, (d) => sizeOf(d, this.platform));
      return { p, deps, build, sizes };
    });
    for (const { p, deps, build, sizes } of scanned) {
      const idle = p.lastUsedAt === null || now - p.lastUsedAt >= IDLE_DAYS * DAY;
      const used = p.lastUsedAt === null ? "" : ` Last used in Rig ${ago(now - p.lastUsedAt)}.`;
      const blocked = this.busy(p.path);
      const sum = (list: string[], from: number) =>
        list.reduce((n, _d, i) => n + (sizes[from + i] ?? 0), 0);
      const names = (list: string[]) => {
        const counts = new Map<string, number>();
        for (const d of list) counts.set(basename(d), (counts.get(basename(d)) ?? 0) + 1);
        return [...counts]
          .map(([n, c]) => (c > 1 ? `${c} ${n}` : n))
          .slice(0, 4)
          .join(", ");
      };
      if (deps.length)
        out.push({
          id: `deps:${p.id}`,
          group: "projects",
          title: `${p.name}: dependencies`,
          detail: `${names(deps)}. Run the project's install command (like \`npm install\`) to get them back.${used}`,
          paths: deps,
          bytes: sum(deps, 0),
          safe: idle,
          lastUsedAt: p.lastUsedAt,
          blocked,
          action: { kind: "paths", paths: deps },
        });
      if (build.length)
        out.push({
          id: `build:${p.id}`,
          group: "projects",
          title: `${p.name}: build output`,
          detail: `${names(build)}. Ignored by Git and rebuilt by the next build.${used}`,
          paths: build,
          bytes: sum(build, deps.length),
          safe: idle,
          lastUsedAt: p.lastUsedAt,
          blocked,
          action: { kind: "paths", paths: build },
        });
    }
    return out;
  }

  private async caches(): Promise<Found[]> {
    const list = cacheDirs(this.home, this.platform).filter((c) => isDir(c.path));
    return pool(list, 4, async (c) => ({
      id: `cache:${c.name}`,
      group: "caches" as CleanupGroup,
      title: c.name,
      detail: c.detail,
      paths: [c.path],
      bytes: await sizeOf(c.path, this.platform),
      safe: c.safe,
      lastUsedAt: null,
      blocked: null,
      action: { kind: "children", dir: c.path } as Action,
    }));
  }

  /** Paths of running programs, lowercased, to tell whether an app is open. */
  private async processes(): Promise<string> {
    if (this.platform === "win32") return "";
    try {
      const { stdout } = await run("ps", ["-axo", "comm="], { timeout: 5000, maxBuffer: 8 * MB });
      return stdout.toLowerCase();
    } catch {
      return "";
    }
  }

  /** Caches apps keep and rebuild: ~/Library/Caches and the Chromium-style caches apps keep. */
  private async appCaches(procs: string): Promise<Found[]> {
    const mac = this.platform === "darwin";
    const out: Found[] = [];
    const known = new Set(cacheDirs(this.home, this.platform).map((c) => real(c.path)));
    const running = (name: string) => {
      const n = name.toLowerCase();
      const alias: Record<string, string> = { google: "google chrome", code: "visual studio code" };
      const look = alias[n] ?? n;
      return look.length >= 3 && procs.includes(look);
    };

    // 1. Everything in ~/Library/Caches (macOS), except what Developer caches already lists.
    if (mac) {
      const dir = join(this.home, "Library", "Caches");
      const names = this.list(dir).filter(
        (n) => !n.startsWith("com.apple.") && isDir(join(dir, n)) && !known.has(real(join(dir, n))),
      );
      const sized = await pool(names, 4, async (n) => ({
        n,
        bytes: await sizeOf(join(dir, n), this.platform),
      }));
      for (const { n, bytes } of sized) {
        if (bytes < MIN_BYTES) continue;
        const name = n === "Google" ? "Chrome" : appName(n);
        const updater = /updater|shipit/i.test(n);
        const open = !updater && running(n === "Google" ? n : (name.split(/[-_.]/)[0] ?? name));
        out.push({
          id: `appcache:${n}`,
          group: "apps",
          title: updater
            ? `${name.replace(/[-_.]?updater$/i, "")} update downloads`
            : `${name} cache`,
          detail: updater
            ? "Updates the app already downloaded and installed."
            : `Files ${name} keeps to work faster. It rebuilds them.`,
          paths: [join(dir, n)],
          bytes,
          safe: updater || !open,
          lastUsedAt: null,
          blocked: open ? `Quit ${name} first. It's using these files.` : null,
          action: { kind: "children", dir: join(dir, n) },
        });
      }
    }

    // 2. Chromium and Electron caches inside each app's own folder.
    const roots = mac
      ? [join(this.home, "Library", "Application Support")]
      : this.platform === "win32"
        ? [this.env("APPDATA") || join(this.home, "AppData", "Roaming")]
        : [this.env("XDG_CONFIG_HOME") || join(this.home, ".config")];
    const apps = roots.flatMap((r) =>
      this.list(r)
        .filter((n) => isDir(join(r, n)) && !/installer/i.test(n))
        .map((n) => ({ name: n, path: join(r, n) })),
    );
    const found = await pool(apps, 4, async (a) => {
      const dirs = this.appCacheDirs(a.path);
      if (!dirs.length) return null;
      const sizes = await pool(dirs, 4, (d) => sizeOf(d, this.platform));
      return { a, dirs, bytes: sizes.reduce((x, y) => x + y, 0) };
    });
    for (const f of found) {
      if (!f || f.bytes < MIN_BYTES) continue;
      const name = f.a.name === "Google" ? "Chrome" : f.a.name;
      const open = running(f.a.name);
      out.push({
        id: `appdata:${f.a.path}`,
        group: "apps",
        title: `${name}: caches and logs`,
        detail: `Its browser cache, compiled code, shader caches, logs and downloaded components, which ${name} rebuilds. Settings, history, sign-ins and extensions stay.`,
        paths: f.dirs,
        bytes: f.bytes,
        safe: !open,
        lastUsedAt: null,
        blocked: open ? `Quit ${name} first. It's using these files.` : null,
        action: { kind: "paths", paths: f.dirs },
      });
    }

    // 3. Sandboxed apps (macOS): their own Caches folder.
    if (mac) {
      const dir = join(this.home, "Library", "Containers");
      const ids = this.list(dir).filter((n) => !n.startsWith("com.apple."));
      const sized = await pool(ids, 4, async (id) => {
        const caches = join(dir, id, "Data", "Library", "Caches");
        if (!isDir(caches)) return null;
        return { id, caches, bytes: await sizeOf(caches, this.platform) };
      });
      for (const c of sized) {
        if (!c || c.bytes < MIN_BYTES) continue;
        const name = appName(c.id);
        out.push({
          id: `container:${c.id}`,
          group: "apps",
          title: `${name} cache`,
          detail: `Files ${name} keeps to work faster. It rebuilds them; quit it first.`,
          paths: [c.caches],
          bytes: c.bytes,
          safe: false,
          lastUsedAt: null,
          blocked: null,
          action: { kind: "children", dir: c.caches },
        });
      }
    }
    return out;
  }

  /** Cache folders under one app's folder, a few levels deep. */
  private appCacheDirs(root: string): string[] {
    const hits: string[] = [];
    const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
    let budget = 3000;
    while (stack.length && budget-- > 0) {
      const { dir, depth } = stack.pop() as { dir: string; depth: number };
      for (const name of this.list(dir)) {
        const p = join(dir, name);
        if (!isDir(p) || APP_SKIP.has(name)) continue;
        if (
          APP_CACHE_DIRS.has(name) ||
          (basename(dir) === "Service Worker" && SERVICE_WORKER_CACHES.has(name))
        )
          hits.push(p);
        else if (depth < 3) stack.push({ dir: p, depth: depth + 1 });
      }
    }
    return hits;
  }

  private list(dir: string): string[] {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  }

  /** Installers left in Downloads and on the Desktop, and installer apps' leftover downloads. */
  private async installers(): Promise<Found[]> {
    const out: Found[] = [];
    const now = this.now();
    for (const folder of ["Downloads", "Desktop"]) {
      const root = join(this.home, folder);
      const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
      while (stack.length) {
        const { dir, depth } = stack.pop() as { dir: string; depth: number };
        for (const name of this.list(dir)) {
          if (name.startsWith(".")) continue;
          const p = join(dir, name);
          let st: import("node:fs").Stats;
          try {
            st = lstatSync(p);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            if (depth < 1 && !name.endsWith(".app")) stack.push({ dir: p, depth: depth + 1 });
            continue;
          }
          if (
            !st.isFile() ||
            st.size < MIN_BYTES ||
            !INSTALLER_EXT.has(extname(name).toLowerCase())
          )
            continue;
          const age = now - st.mtimeMs;
          out.push({
            id: `installer:${p}`,
            group: "installers",
            title: name,
            detail: `In ${relative(this.home, dir) || "your home folder"}, downloaded ${ago(age)}. Apps you installed from it keep working.`,
            paths: [p],
            bytes: st.size,
            safe: age > 3 * DAY && this.platform !== "win32",
            lastUsedAt: st.mtimeMs,
            blocked: this.platform === "win32" ? NO_RECYCLE_BIN : null,
            trash: true,
            action: { kind: "trash", paths: [p] },
          });
        }
      }
    }
    if (this.platform === "darwin") {
      const support = join(this.home, "Library", "Application Support");
      for (const name of this.list(support).filter((n) => /installer/i.test(n))) {
        const p = join(support, name);
        if (!isDir(p)) continue;
        out.push({
          id: `installer-app:${name}`,
          group: "installers",
          title: `${name.replace(/^(com|org|io|net)\./, "").replaceAll(".", " ")} leftovers`,
          detail:
            "Files an installer downloaded to set an app up. Running the installer again downloads them again.",
          paths: [p],
          bytes: await sizeOf(p, this.platform),
          safe: false,
          lastUsedAt: null,
          blocked: null,
          action: { kind: "paths", paths: [p] },
        });
      }
    }
    return out;
  }

  /** What Docker can let go of. Volumes hold data and are never included. */
  private async docker(): Promise<Found[]> {
    const bin = ["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "/usr/bin/docker"].find((b) =>
      existsSync(b),
    );
    if (!bin) return [];
    let stdout = "";
    try {
      ({ stdout } = await run(bin, ["system", "df", "--format", "{{json .}}"], {
        timeout: 15_000,
      }));
    } catch {
      // Docker isn't running: show its disk image so the space isn't a mystery.
      const vms = join(this.home, "Library", "Containers", "com.docker.docker", "Data", "vms");
      if (this.platform !== "darwin" || !isDir(vms)) return [];
      return [
        {
          id: "docker",
          group: "docker",
          title: "Docker Desktop's disk",
          detail:
            "Where Docker keeps images, containers, volumes and build cache. Start Docker Desktop and scan again to see what it can let go of.",
          paths: [vms],
          bytes: await sizeOf(vms, this.platform),
          safe: false,
          lastUsedAt: null,
          blocked: "Docker isn't running.",
          action: { kind: "docker", bin },
        },
      ];
    }
    let bytes = 0;
    for (const line of stdout.split("\n")) {
      try {
        const row = JSON.parse(line) as { Type?: string; Reclaimable?: string };
        if (row.Type && !/volume/i.test(row.Type)) bytes += dockerBytes(row.Reclaimable ?? "");
      } catch {}
    }
    return [
      {
        id: "docker",
        group: "docker",
        title: "Docker: unused images, stopped containers and build cache",
        detail:
          "Images no container uses, stopped containers and the build cache. Docker downloads or rebuilds them when needed. Volumes, where containers keep data, stay.",
        paths: [],
        bytes,
        safe: false,
        lastUsedAt: null,
        blocked: null,
        action: { kind: "docker", bin },
      },
    ];
  }

  /** Android emulators and system images, and Xcode archives. */
  private async emulators(procs: string): Promise<Found[]> {
    const out: Found[] = [];
    const avd = join(this.home, ".android", "avd");
    for (const name of this.list(avd).filter((n) => n.endsWith(".avd"))) {
      const p = join(avd, name);
      const label = name.replace(/\.avd$/, "");
      out.push({
        id: `avd:${name}`,
        group: "emulators",
        title: `Android emulator ${label.replaceAll("_", " ")}`,
        detail:
          "The virtual phone with its apps and data. Make a new one in Android Studio's Device Manager.",
        paths: [p, join(avd, `${label}.ini`)],
        bytes: await sizeOf(p, this.platform),
        safe: false,
        lastUsedAt: null,
        blocked:
          procs.includes("qemu-system") && procs.includes(label.toLowerCase())
            ? "This emulator is running."
            : null,
        action: { kind: "paths", paths: [p, join(avd, `${label}.ini`)] },
      });
    }
    const sdk =
      this.platform === "darwin"
        ? join(this.home, "Library", "Android", "sdk")
        : this.platform === "win32"
          ? join(this.env("LOCALAPPDATA") || join(this.home, "AppData", "Local"), "Android", "Sdk")
          : join(this.home, "Android", "Sdk");
    const images = join(sdk, "system-images");
    if (isDir(images))
      out.push({
        id: "android-images",
        group: "emulators",
        title: "Android system images",
        detail:
          "What emulators start from. Android Studio downloads one again when you make an emulator.",
        paths: [images],
        bytes: await sizeOf(images, this.platform),
        safe: false,
        lastUsedAt: null,
        blocked: null,
        action: { kind: "children", dir: images },
      });
    const archives = join(this.home, "Library", "Developer", "Xcode", "Archives");
    if (this.platform === "darwin" && isDir(archives))
      out.push({
        id: "xcode-archives",
        group: "emulators",
        title: "Xcode archives",
        detail:
          "App builds you archived for release. Keep the ones you may need to read crash reports.",
        paths: [archives],
        bytes: await sizeOf(archives, this.platform),
        safe: false,
        lastUsedAt: null,
        blocked: null,
        action: { kind: "children", dir: archives },
      });
    return out;
  }

  /** Old versions agents updated past, and Grok's old sessions. */
  private async agentLeftovers(): Promise<Found[]> {
    const out: Found[] = [];
    const share = join(this.home, ".local", "share");
    const inUse = new Set<string>();
    for (const dir of [join(this.home, ".local", "bin"), share])
      for (const n of this.list(dir))
        try {
          if (lstatSync(join(dir, n)).isSymbolicLink()) inUse.add(real(join(dir, n)));
        } catch {}
    for (const [agent, dir] of [
      ["Claude Code", join(share, "claude", "versions")],
      ["Cursor Agent", join(share, "cursor-agent", "versions")],
    ] as const) {
      // Hidden entries are updates still being unpacked.
      const entries = this.list(dir)
        .filter((n) => !n.startsWith("."))
        .map((n) => {
          const p = join(dir, n);
          try {
            return { p, at: lstatSync(p).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((e): e is { p: string; at: number } => e !== null)
        .sort((a, b) => b.at - a.at);
      // Keep the newest and any version a command still points at.
      const old = entries
        .slice(1)
        .filter((e) => ![...inUse].some((u) => within(u, real(e.p)) || u === real(e.p)))
        .map((e) => e.p);
      if (!old.length) continue;
      const sizes = await pool(old, 4, (p) => sizeOf(p, this.platform));
      out.push({
        id: `versions:${dir}`,
        group: "agents",
        title: `${agent}: ${plural(old.length, "old version")}`,
        detail: "Versions the agent has updated past. The one in use stays.",
        paths: old,
        bytes: sizes.reduce((a, b) => a + b, 0),
        safe: true,
        lastUsedAt: null,
        blocked: null,
        action: { kind: "paths", paths: old },
      });
    }
    const sessions = join(this.home, ".grok", "agent-host-daemon", "sessions");
    const cutoff = this.now() - 30 * DAY;
    const stale = this.list(sessions)
      .map((n) => join(sessions, n))
      .filter((p) => {
        try {
          return lstatSync(p).mtimeMs < cutoff;
        } catch {
          return false;
        }
      });
    if (stale.length) {
      const sizes = await pool(stale, 6, (p) => sizeOf(p, this.platform));
      out.push({
        id: "grok-sessions",
        group: "agents",
        title: `Grok: ${plural(stale.length, "session")} older than 30 days`,
        detail: "What Grok keeps of each past session. Sessions from the last 30 days stay.",
        paths: stale,
        bytes: sizes.reduce((a, b) => a + b, 0),
        safe: false,
        lastUsedAt: null,
        blocked: null,
        action: { kind: "paths", paths: stale },
      });
    }
    return out;
  }

  /** The biggest files in the home folder, outside app data and hidden folders. */
  private async bigFiles(covered: string[]): Promise<Found[]> {
    const home = this.home;
    let paths: string[] = [];
    if (this.platform === "darwin")
      try {
        const { stdout } = await run("mdfind", ["-onlyin", home, `kMDItemFSSize > ${BIG_FILE}`], {
          timeout: 30_000,
          maxBuffer: 32 * MB,
        });
        paths = stdout.split("\n").filter(Boolean);
      } catch {}
    if (!paths.length) paths = this.walkBig(home);
    const skip = (p: string) => {
      const rel = relative(home, p);
      if (!rel || rel.startsWith("..")) return true;
      const parts = rel.split(sep);
      return (
        parts[0] === "Library" ||
        parts[0] === "AppData" ||
        parts.some((x) => x.startsWith(".") || x === "node_modules" || x.endsWith(".app")) ||
        covered.some((c) => within(p, c))
      );
    };
    const files: Found[] = [];
    for (const p of paths) {
      if (skip(p)) continue;
      let st: import("node:fs").Stats;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size < BIG_FILE) continue;
      files.push({
        id: `file:${p}`,
        group: "files",
        title: basename(p),
        detail: `~/${relative(home, dirname(p))}`.replace(/\/$/, ""),
        paths: [p],
        bytes: st.size,
        safe: false,
        lastUsedAt: st.mtimeMs,
        blocked: this.platform === "win32" ? NO_RECYCLE_BIN : this.busy(p),
        trash: true,
        kind: fileKind(p),
        action: { kind: "trash", paths: [p] },
      });
    }
    return files.sort((a, b) => b.bytes - a.bytes).slice(0, 200);
  }

  /** Big files without Spotlight: a bounded walk that skips app data and hidden folders. */
  private walkBig(root: string): string[] {
    const hits: string[] = [];
    const stack = [root];
    let budget = 300_000;
    while (stack.length && budget-- > 0) {
      const dir = stack.pop() as string;
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.name.startsWith(".") || e.name === "node_modules") continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (dir === root && (e.name === "Library" || e.name === "AppData")) continue;
          stack.push(p);
        } else if (e.isFile())
          try {
            if (lstatSync(p).size >= BIG_FILE) hits.push(p);
          } catch {}
      }
    }
    return hits;
  }

  /** Moves a file or folder to the Trash under a name that's free there. */
  private async toTrash(p: string): Promise<void> {
    // There's no ~/.local/share/Trash on Windows: moving files there would just hide them.
    if (this.platform === "win32") throw new Error(NO_RECYCLE_BIN);
    const dir =
      this.platform === "darwin"
        ? join(this.home, ".Trash")
        : join(this.env("XDG_DATA_HOME") || join(this.home, ".local", "share"), "Trash");
    const files = this.platform === "darwin" ? dir : join(dir, "files");
    await mkdir(files, { recursive: true });
    const ext = extname(p);
    const stem = basename(p, ext);
    let name = basename(p);
    for (let i = 2; existsSync(join(files, name)); i++) name = `${stem} ${i}${ext}`;
    try {
      await rename(p, join(files, name));
    } catch (err) {
      if (this.platform !== "darwin") throw err;
      // No access to ~/.Trash: ask Finder, which puts it back with "Put Back" too.
      await run(
        "osascript",
        [
          "-e",
          "on run argv",
          "-e",
          'tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)',
          "-e",
          "end run",
          p,
        ],
        { timeout: 30_000 },
      );
      return;
    }
    if (this.platform !== "darwin") {
      const info = join(dir, "info");
      await mkdir(info, { recursive: true });
      await writeFile(
        join(info, `${name}.trashinfo`),
        `[Trash Info]\nPath=${encodeURI(p)}\nDeletionDate=${new Date().toISOString().slice(0, 19)}\n`,
      );
    }
  }

  private async trash(): Promise<Found[]> {
    if (this.platform !== "darwin") return [];
    const dir = join(this.home, ".Trash");
    try {
      // macOS only lets apps with Full Disk Access read the Trash.
      readdirSync(dir);
    } catch {
      return [];
    }
    return [
      {
        id: "trash",
        group: "trash",
        title: "Trash",
        detail: "Files you already moved to the Trash. Emptying it can't be undone.",
        paths: [dir],
        bytes: await sizeOf(dir, this.platform),
        safe: false,
        lastUsedAt: null,
        blocked: null,
        action: { kind: "children", dir },
      },
    ];
  }

  private async models(): Promise<Found[]> {
    const list = (await this.deps.models?.().catch(() => [])) ?? [];
    return list.map((m) => ({
      id: `model:${m.id}`,
      group: "models",
      title: `Local model ${m.id}`,
      detail: "Download it again from Local models if you need it later.",
      paths: [],
      bytes: m.sizeBytes,
      safe: false,
      lastUsedAt: null,
      blocked: null,
      action: { kind: "model", id: m.id },
    }));
  }

  /** Folders Clean up may remove from: the home folder, Rig's data and Rig's projects. */
  private allowed(path: string): boolean {
    // Never a symlink: removing it could reach outside these folders.
    try {
      if (lstatSync(path).isSymbolicLink()) return false;
    } catch {
      return false;
    }
    // Compare real paths, so a symlinked parent can't lead outside either.
    const p = real(path);
    const home = real(this.home);
    if (p === home || p === real(this.deps.dataDir)) return false;
    const roots = [home, this.deps.dataDir, ...this.deps.projects().map((x) => x.path)].map(real);
    return roots.some((r) => within(p, r) && p !== r);
  }

  async run(ids: string[]): Promise<CleanupResult> {
    let freed = 0;
    const removed: string[] = [];
    const failed: { id: string; error: string }[] = [];
    for (const id of ids) {
      const item = this.last.get(id);
      if (!item) {
        failed.push({ id, error: "Scan again; this item is out of date." });
        continue;
      }
      const blocked = item.paths.map((p) => this.busy(p)).find(Boolean) ?? null;
      if (blocked) {
        failed.push({ id, error: blocked });
        continue;
      }
      try {
        await this.remove(item.action);
        freed += item.bytes;
        removed.push(id);
        this.last.delete(id);
      } catch (err) {
        failed.push({ id, error: (err as Error).message });
      }
    }
    const scan = await this.scan();
    return { freedBytes: freed, removed, failed, scan };
  }

  private async remove(a: Action): Promise<void> {
    const guard = (p: string) => {
      if (!this.allowed(p)) throw new Error(`Rig won't remove ${p}.`);
    };
    switch (a.kind) {
      case "paths":
        for (const p of a.paths) {
          if (!existsSync(p)) continue;
          guard(p);
          await rm(p, { recursive: true, force: true, maxRetries: 2 });
        }
        return;
      case "children": {
        if (!existsSync(a.dir)) return;
        guard(a.dir);
        // Keep the folder itself: tools and Finder expect it to exist.
        for (const name of readdirSync(a.dir))
          await rm(join(a.dir, name), { recursive: true, force: true, maxRetries: 2 });
        return;
      }
      case "worktree": {
        if (!within(resolve(a.path), resolve(this.deps.worktreeRoot)))
          throw new Error(`Rig won't remove ${a.path}.`);
        if (!existsSync(a.path)) return;
        guard(a.path);
        const repo = worktreeRepo(a.path);
        if (repo && existsSync(repo)) {
          try {
            await run("git", ["-C", repo, "worktree", "remove", "--force", a.path], {
              timeout: 60_000,
            });
            return;
          } catch {}
        }
        await rm(a.path, { recursive: true, force: true, maxRetries: 2 });
        if (repo && existsSync(repo))
          await run("git", ["-C", repo, "worktree", "prune"], { timeout: 30_000 }).catch(() => {});
        return;
      }
      case "model":
        if (!this.deps.removeModel) throw new Error("Local models aren't available.");
        await this.deps.removeModel(a.id);
        return;
      case "trash":
        for (const p of a.paths) {
          if (!existsSync(p)) continue;
          guard(p);
          await this.toTrash(p);
        }
        return;
      case "docker":
        await run(a.bin, ["container", "prune", "-f"], { timeout: 120_000 });
        await run(a.bin, ["image", "prune", "-af"], { timeout: 300_000 });
        await run(a.bin, ["builder", "prune", "-af"], { timeout: 300_000 });
        return;
    }
  }
}
