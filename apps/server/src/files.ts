import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { type ImageRef, type ImageUpload, MAX_IMAGE_BYTES } from "@rigcode/contracts";
import { dataDir } from "./config.js";

const run = promisify(execFile);

// ---------- Images ----------

const EXT: Record<ImageRef["mediaType"], string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

export function attachmentsDir() {
  return join(dataDir(), "attachments");
}

/** File name of a stored image, or null when `id` isn't one Rig made (no path tricks). */
export function attachmentFile(id: string): string | null {
  return /^[0-9a-f-]{36}\.(png|jpg|gif|webp|svg)$/.test(id) ? join(attachmentsDir(), id) : null;
}

/** Saves uploaded images; returns what messages store and the paths agents read. */
export function saveImages(images: ImageUpload[]): { refs: ImageRef[]; paths: string[] } {
  const dir = attachmentsDir();
  mkdirSync(dir, { recursive: true });
  const refs: ImageRef[] = [];
  const paths: string[] = [];
  for (const image of images) {
    const bytes = Buffer.from(image.data, "base64");
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`${image.name} is larger than 10 MB`);
    const id = `${randomUUID()}.${EXT[image.mediaType]}`;
    const path = join(dir, id);
    writeFileSync(path, bytes);
    refs.push({ id, name: image.name, mediaType: image.mediaType });
    paths.push(path);
  }
  return { refs, paths };
}

const LOCAL_MEDIA_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
};

const MEDIA_SEARCH_SKIP = new Set([
  "node_modules",
  ".git",
  "Library",
  ".cache",
  "dist",
  "build",
  ".next",
  "out",
  "coverage",
  "vendor",
]);

function mediaAt(filePath: string): { path: string; contentType: string } | null {
  let path: string;
  try {
    path = realpathSync(resolve(filePath));
  } catch {
    return null;
  }
  const contentType = LOCAL_MEDIA_EXT[extname(path).toLowerCase()];
  if (!contentType) return null;
  try {
    if (!statSync(path).isFile()) return null;
  } catch {
    return null;
  }
  return { path, contentType };
}

/** Look for `rel` under `root`, checking each directory up to maxDepth. */
function findRelUnder(root: string, rel: string, maxDepth: number): string | null {
  const walk = (dir: string, depth: number): string | null => {
    const candidate = join(dir, rel);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* miss */
    }
    if (depth >= maxDepth) return null;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || MEDIA_SEARCH_SKIP.has(e.name)) continue;
      const hit = walk(join(dir, e.name), depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  try {
    if (!statSync(root).isDirectory()) return null;
  } catch {
    return null;
  }
  return walk(root, 0);
}

/**
 * When the thread cwd is wrong (e.g. agent saved into another repo), find the file by a
 * trailing relative suffix under common home folders.
 */
function searchMediaBySuffix(input: string): { path: string; contentType: string } | null {
  const parts = input
    .replace(/\\/g, "/")
    .split("/")
    .filter((p) => p && p !== "." && p !== "..");
  if (parts.length < 1) return null;
  const home = homedir();
  const roots: [string, number][] = [
    [join(home, "Documents"), 5],
    [join(home, "Documents", "Personal-Github"), 4],
    [join(home, ".cursor", "projects"), 4],
    [join(home, ".t3", "projects"), 3],
    [join(home, "Desktop"), 3],
    [join(home, "Downloads"), 3],
    [home, 2],
  ];
  // Prefer longer suffixes; allow basename when distinctive (avoids matching every logo.png).
  const minN = parts.length >= 2 ? 2 : 1;
  const base = parts[parts.length - 1] ?? "";
  for (let n = Math.min(5, parts.length); n >= minN; n--) {
    if (n === 1 && base.length < 10) continue;
    const rel = parts.slice(-n).join("/");
    if (!LOCAL_MEDIA_EXT[extname(rel).toLowerCase()]) continue;
    for (const [root, depth] of roots) {
      const found = findRelUnder(root, rel, depth);
      if (!found) continue;
      const hit = mediaAt(found);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Resolve a local media path for preview. Tries absolute path, then cwd + relative, then a
 * short search under Documents/Desktop when the thread project isn't where the file lives.
 */
export function resolveLocalMedia(
  raw: string,
  cwd?: string,
): { path: string; contentType: string } | null {
  const expanded = raw.trim().replace(/^~(?=$|[\\/])/, homedir());
  const candidates: string[] = [];
  // isAbsolute, not startsWith("/"): Windows paths look like C:\Users\…
  const abs = isAbsolute(expanded);
  const base = cwd && isAbsolute(cwd) ? cwd : null;
  if (abs) candidates.push(expanded);
  if (base && !abs) candidates.push(resolve(base, expanded));
  // Absolute path that doesn't exist: also try basename under cwd (agent cwd vs save dir).
  if (abs && base) {
    const name = basename(expanded);
    if (name) candidates.push(resolve(base, name));
  }

  for (const c of candidates) {
    const hit = mediaAt(c);
    if (hit) return hit;
  }
  if (!expanded) return null;
  return searchMediaBySuffix(expanded);
}

/** Copy an on-disk image into Rig attachments (for import / tool results). */
export function importImageFile(filePath: string, name?: string): ImageRef | null {
  const media = resolveLocalMedia(filePath);
  if (!media || media.contentType.startsWith("text/")) return null;
  const mediaType = media.contentType as ImageUpload["mediaType"];
  if (!(mediaType in EXT)) return null;
  try {
    const data = readFileSync(media.path);
    if (data.length > MAX_IMAGE_BYTES) return null;
    return saveImages([
      {
        name: name || basename(media.path) || "image",
        mediaType,
        data: data.toString("base64"),
      },
    ]).refs[0]!;
  } catch {
    return null;
  }
}

/** Save base64 image blocks (Claude tool results) into attachments; return markdown. */
export function saveImageBlocks(content: unknown): { markdown: string; refs: ImageRef[] } {
  if (!Array.isArray(content)) return { markdown: "", refs: [] };
  const uploads: ImageUpload[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as {
      type?: string;
      source?: { media_type?: string; data?: string };
    };
    if (b.type !== "image" || !b.source?.data || !b.source.media_type) continue;
    const mediaType = b.source.media_type as ImageUpload["mediaType"];
    if (!(mediaType in EXT)) continue;
    uploads.push({
      name: `tool.${EXT[mediaType]}`,
      mediaType,
      data: b.source.data,
    });
  }
  if (!uploads.length) return { markdown: "", refs: [] };
  try {
    const { refs } = saveImages(uploads.slice(0, 8));
    return {
      refs,
      markdown: refs.map((r) => `![${r.name}](/__rig/attachments/${r.id})`).join("\n"),
    };
  } catch {
    return { markdown: "", refs: [] };
  }
}

// ---------- File search for @-mentions ----------

const SKIP = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "target",
  ".venv",
]);
const LIMIT = 20_000;
const cache = new Map<string, { at: number; files: Promise<string[]> }>();

/** Files git knows about (tracked plus untracked, minus ignored); a plain walk outside git. */
async function listFiles(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await run(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd, maxBuffer: 64 * 1024 * 1024 },
    );
    return stdout.split("\0").filter(Boolean).slice(0, LIMIT);
  } catch {
    const out: string[] = [];
    const walk = (dir: string) => {
      if (out.length >= LIMIT) return;
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (out.length >= LIMIT) return;
        if (e.isDirectory()) {
          if (!SKIP.has(e.name) && !e.name.startsWith(".")) walk(join(dir, e.name));
        } else if (e.isFile()) out.push(relative(cwd, join(dir, e.name)));
      }
    };
    walk(cwd);
    return out;
  }
}

function files(cwd: string) {
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < 10_000) return hit.files;
  const entry = { at: Date.now(), files: listFiles(cwd) };
  cache.set(cwd, entry);
  return entry.files;
}

/**
 * Scores `path` for `query`: every query character must appear in order. Matches in the file
 * name, at word starts and in a row score higher; shorter paths win ties. Exported for tests.
 */
export function score(path: string, query: string): number {
  if (!query) return 1;
  const p = path.toLowerCase();
  const q = query.toLowerCase();
  const nameStart = p.lastIndexOf("/") + 1;
  let s = 0;
  let at = -1;
  for (const ch of q) {
    const i = p.indexOf(ch, at + 1);
    if (i < 0) return 0;
    s += 1;
    if (i === at + 1) s += 2; // consecutive
    if (i >= nameStart) s += 1;
    if (i === 0 || "/._-".includes(p[i - 1] as string)) s += 2;
    at = i;
  }
  if (p.slice(nameStart).startsWith(q)) s += 10;
  return s - path.length / 100;
}

export async function searchFiles(cwd: string, query: string, max = 30): Promise<string[]> {
  const all = await files(cwd);
  const q = query.trim();
  return all
    .map((f) => [f, score(f, q)] as const)
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([f]) => f);
}

/** Biggest image `media.get` sends over the socket (base64 adds a third on top). */
export const MAX_SOCKET_MEDIA_BYTES = 10 * 1024 * 1024;

/**
 * The image behind a `/__rig/attachments/…` or `/__rig/local-file?…` URL, for clients that can
 * only reach Rig over the socket (phones on the relay). Same files the HTTP routes serve, but
 * images only: HTML previews need the sandboxed HTTP response.
 */
export function mediaOverSocket(url: string): { contentType: string; base64: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url, "http://rig.local");
  } catch {
    return null;
  }
  let media: { path: string; contentType: string } | null = null;
  if (parsed.pathname.startsWith("/__rig/attachments/")) {
    const file = attachmentFile(decodeURIComponent(parsed.pathname.slice(19)));
    const type = {
      png: "image/png",
      jpg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      svg: "image/svg+xml",
    }[extname(file ?? "").slice(1)];
    if (file && type && existsSync(file)) media = { path: file, contentType: type };
  } else if (parsed.pathname === "/__rig/local-file") {
    media = resolveLocalMedia(
      parsed.searchParams.get("path") ?? "",
      parsed.searchParams.get("cwd") || undefined,
    );
  }
  if (!media?.contentType.startsWith("image/")) return null;
  if (statSync(media.path).size > MAX_SOCKET_MEDIA_BYTES) return null;
  return { contentType: media.contentType, base64: readFileSync(media.path).toString("base64") };
}
