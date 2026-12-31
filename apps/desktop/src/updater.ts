import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { access, constants } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { app } from "electron";
import {
  isHttps,
  isSafeBundlePath,
  isSafeFileName,
  isSafeLinkTarget,
  isVersion,
  signatureUrl,
  UPDATE_PUBLIC_KEY,
  verifyFeed,
} from "./feed";

const run = promisify(execFile);

/**
 * Self-updater for builds that aren't signed with an Apple Developer ID (Squirrel.Mac, and so
 * electron-updater, refuse those). It reads latest.json from the newest GitHub release and builds
 * the new Rig.app from the running one plus only the packs that changed (usually a megabyte or two),
 * falling back to the full disk image. Downloads go through Node, so macOS doesn't quarantine them,
 * and everything is checked against SHA-256 hashes before it's used. The swap happens after Rig quits: right away when the user clicks Restart, or on the next
 * normal quit.
 */

/** Published next to the DMG on every release by scripts/package.mjs. */
export type Manifest = {
  version: string;
  /** The full disk image, used when packs aren't available or fail. */
  url: string;
  sha256: string;
  size: number;
  notes?: string;
  packs?: Pack[];
  files?: ManifestFile[];
  /** The Windows zip (Windows can't install itself yet; it's offered as a download). */
  windows?: { version: string; url: string; sha256?: string; size?: number; arch?: string };
};

/** A .tar.gz of part of Rig.app (see apps/desktop/scripts/packs.mjs). */
type Pack = { name: string; id: string; file: string; url: string; size: number; sha256: string };
/** One file (k "f": hash, size, executable) or symlink (k "l": target) in the released app. */
type ManifestFile = {
  p: string;
  k: "f" | "l";
  h?: string;
  s?: number;
  x?: boolean;
  t?: string;
  pk: string;
};

/** Whether `root/f.p` is exactly the released file or symlink. Streams, so the UI stays responsive. */
async function matches(root: string, f: ManifestFile): Promise<boolean> {
  const path = join(root, f.p);
  try {
    const st = lstatSync(path);
    if (f.k === "l") return st.isSymbolicLink() && readlinkSync(path) === f.t;
    if (!st.isFile() || st.size !== f.s || ((st.mode & 0o111) !== 0) !== !!f.x) return false;
    const hash = createHash("sha256");
    await pipeline(createReadStream(path), hash);
    return hash.digest("hex") === f.h;
  } catch {
    return false;
  }
}

/** Whether every file in the list matches under root. */
async function allMatch(root: string, files: ManifestFile[]): Promise<boolean> {
  for (const f of files) if (!(await matches(root, f))) return false;
  return true;
}

/** Deletes files, links and leftover empty folders under root that aren't in `want`. */
function pruneExtra(root: string, rel: string, want: Set<string>): boolean {
  let kept = false;
  for (const name of readdirSync(join(root, rel))) {
    const p = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(root, p));
    if (st.isDirectory() && !st.isSymbolicLink()) {
      if (pruneExtra(root, p, want)) kept = true;
      else rmSync(join(root, p), { recursive: true, force: true });
    } else if (want.has(p)) kept = true;
    else rmSync(join(root, p), { force: true });
  }
  return kept;
}

export type UpdateState =
  | { status: "idle" | "checking" | "current" }
  | { status: "downloading"; version: string; received: number; total: number }
  | { status: "ready"; version: string; notes?: string }
  | { status: "unsupported"; version: string; reason: string; url: string }
  | { status: "error"; message: string };

/** A test feed, for development only: a packaged Rig never takes its updates from elsewhere. */
const TEST_FEED = app.isPackaged ? undefined : process.env.RIG_UPDATE_FEED;
const FEED =
  TEST_FEED ?? "https://github.com/github-bishwajeet/rigcode/releases/latest/download/latest.json";
/** In development, a test feed may be signed with a test key. */
const PUBLIC_KEY = (!app.isPackaged && process.env.RIG_UPDATE_PUBLIC_KEY) || UPDATE_PUBLIC_KEY;

/**
 * Downloads the feed and its signature and returns the feed only if Rig's release key signed it.
 * Exported for tests.
 */
export async function fetchSignedFeed(
  feed: string,
  publicKey: string,
  get: typeof fetch = fetch,
): Promise<Manifest> {
  const headers = { "cache-control": "no-cache" };
  const [res, sig] = await Promise.all([
    get(feed, { headers }),
    get(signatureUrl(feed), { headers }),
  ]);
  if (!res.ok) throw new Error(`Update check failed (${res.status})`);
  const body = new Uint8Array(await res.arrayBuffer());
  // A release without a signature, or a signature that doesn't match, is never installed.
  if (!sig.ok || !verifyFeed(body, await sig.text(), publicKey))
    throw new Error("The update information isn't signed by Rig. Try again later.");
  return checkManifest(JSON.parse(Buffer.from(body).toString("utf8")) as Manifest);
}

/**
 * Rejects a feed whose paths or links could reach outside the app bundle or the download folder,
 * or whose downloads aren't https. Run before anything is joined, deleted or fetched.
 */
export function checkManifest(
  m: Manifest,
  platform: NodeJS.Platform = process.platform,
  // Development test feeds may serve from this computer over plain http.
  allowLoopbackHttp = !!TEST_FEED,
): Manifest {
  const bad = (what: string) => new Error(`The update information is invalid (${what})`);
  const secure = (url: unknown) =>
    isHttps(url) ||
    (allowLoopbackHttp && typeof url === "string" && /^http:\/\/127\.0\.0\.1[:/]/.test(url));
  if (!m || typeof m !== "object") throw bad("not an object");
  if (platform === "win32") {
    if (m.windows && (!isVersion(m.windows.version) || !secure(m.windows.url)))
      throw bad("windows");
    return m;
  }
  if (!isVersion(m.version)) throw bad("version");
  if (!secure(m.url)) throw bad("url");
  if (m.packs !== undefined && !Array.isArray(m.packs)) throw bad("packs");
  if (m.files !== undefined && !Array.isArray(m.files)) throw bad("files");
  for (const p of m.packs ?? [])
    if (!isSafeFileName(p.file) || !secure(p.url) || !/^[0-9a-f]{64}$/.test(p.sha256))
      throw bad(`pack ${String(p.name)}`);
  for (const f of m.files ?? [])
    if (!isSafeBundlePath(f.p) || (f.k === "l" && !isSafeLinkTarget(f.p, f.t)))
      throw bad(`file ${String(f.p).slice(0, 80)}`);
  return m;
}
const RELEASES = "https://github.com/github-bishwajeet/rigcode/releases/latest";
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

/** -1, 0 or 1 for x.y.z versions. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** The running Rig.app bundle, or null in dev and on other platforms. */
function currentBundle(): string | null {
  if (!app.isPackaged || process.platform !== "darwin") return null;
  const m = app.getAppPath().match(/^(.*?\.app)\//);
  return m?.[1] ?? null;
}

const isPackagedWindows = () => app.isPackaged && process.platform === "win32";

export class Updater {
  state: UpdateState = { status: "idle" };
  private staged: { app: string; version: string } | null = null;
  private busy = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private dir: string,
    private emit: (state: UpdateState) => void,
    private log: (line: string) => void,
    /** Fetches what the staged version needs besides the app itself (its Claude binary). */
    private prepare?: (
      stagedApp: string,
      progress: (bytes: number, total: number) => void,
    ) => Promise<void>,
  ) {}

  get enabled() {
    return currentBundle() !== null || isPackagedWindows() || !!TEST_FEED;
  }

  start() {
    if (!this.enabled) return;
    setTimeout(() => void this.check(), 15_000);
    this.timer = setInterval(() => void this.check(), CHECK_EVERY_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  private set(state: UpdateState) {
    this.state = state;
    this.emit(state);
  }

  /** Looks for a newer release and, if there is one, downloads and stages it. */
  async check(): Promise<UpdateState> {
    if (!this.enabled || this.busy || this.staged) return this.state;
    this.busy = true;
    const quiet = this.state.status === "idle" || this.state.status === "current";
    if (!quiet) this.set({ status: "checking" });
    try {
      const m = await fetchSignedFeed(FEED, PUBLIC_KEY);
      if (isPackagedWindows()) return this.offerWindowsDownload(m);
      if (!m.version || !m.url || !/^[0-9a-f]{64}$/.test(m.sha256))
        throw new Error("The update information is incomplete");
      if (compareVersions(m.version, app.getVersion()) <= 0) {
        this.set({ status: "current" });
        return this.state;
      }
      this.log(`Update ${m.version} available`);
      const why = await this.cannotInstall();
      if (why) {
        this.set({ status: "unsupported", version: m.version, reason: why, url: RELEASES });
        return this.state;
      }
      await this.download(m);
    } catch (err) {
      this.log(`Update failed: ${(err as Error).message}`);
      this.set({ status: "error", message: (err as Error).message });
    } finally {
      this.busy = false;
    }
    return this.state;
  }

  /** Windows: a newer zip is shown with a Download button (the UI's "unsupported" card). */
  private offerWindowsDownload(m: Manifest): UpdateState {
    const w = m.windows;
    const ok =
      w &&
      typeof w.version === "string" &&
      typeof w.url === "string" &&
      /^https:\/\//.test(w.url) &&
      (!w.arch || w.arch === process.arch);
    if (!ok || compareVersions(w.version, app.getVersion()) <= 0) {
      this.set({ status: "current" });
      return this.state;
    }
    this.log(`Update ${w.version} available for Windows`);
    this.set({
      status: "unsupported",
      version: w.version,
      reason: "Download the new version, then replace this Rig folder with the one in the zip",
      url: w.url,
    });
    return this.state;
  }

  /** Reasons Rig can't replace itself, so the UI can offer the download page instead. */
  private async cannotInstall(): Promise<string | null> {
    const bundle = currentBundle();
    if (!bundle) return TEST_FEED ? null : "Updates work in the packaged app only";
    if (bundle.includes("/AppTranslocation/"))
      return "Move Rig to your Applications folder to get updates automatically";
    if (bundle.startsWith("/Volumes/"))
      return "Rig is running from the disk image. Move it to Applications to get updates";
    try {
      await access(dirname(bundle), constants.W_OK);
    } catch {
      return `Rig can't write to ${dirname(bundle)}`;
    }
    return null;
  }

  private async download(m: Manifest) {
    const work = join(this.dir, m.version);
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    const staged = join(work, "Rig.app");

    let how = "full";
    const bundle = currentBundle();
    if (m.packs?.length && m.files?.length && bundle) {
      try {
        how = await this.applyPacks(m, bundle, work, staged);
      } catch (err) {
        this.log(`Small update failed (${(err as Error).message}); downloading the full app`);
        rmSync(staged, { recursive: true, force: true });
      }
    }
    if (!existsSync(staged)) await this.fullDownload(m, work, staged);

    const plist = readFileSync(join(staged, "Contents", "Info.plist"), "utf8");
    const version = plist.match(/CFBundleShortVersionString<\/key>\s*<string>([^<]+)/)?.[1];
    if (version !== m.version) throw new Error(`Expected Rig ${m.version}, got ${version}`);
    await run("codesign", ["--verify", "--deep", staged]);
    if (this.prepare) {
      let lastEmit = 0;
      await this.prepare(staged, (received, total) => {
        if (Date.now() - lastEmit < 250) return;
        lastEmit = Date.now();
        this.set({ status: "downloading", version: m.version, received, total });
      });
    }

    this.staged = { app: staged, version: m.version };
    this.log(`Update ${m.version} ready (${how})`);
    this.set({ status: "ready", version: m.version, notes: m.notes });
  }

  /** Downloads `url` to `dest`, reporting progress, and checks its SHA-256. */
  private async fetchTo(
    url: string,
    dest: string,
    sha: string,
    progress: (bytes: number) => void,
  ): Promise<void> {
    // The feed was checked already (checkManifest); this keeps every download path honest.
    if (app.isPackaged && !isHttps(url)) throw new Error("Updates download over https only");
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error(`Download failed (${res.status})`);
    const hash = createHash("sha256");
    const body = Readable.fromWeb(res.body as never);
    body.on("data", (chunk: Buffer) => {
      hash.update(chunk);
      progress(chunk.length);
    });
    await pipeline(body, createWriteStream(dest));
    if (hash.digest("hex") !== sha) throw new Error("The download was damaged. Try again later.");
  }

  private progress(version: string, total: number) {
    let received = 0;
    let lastEmit = 0;
    return (bytes: number) => {
      received += bytes;
      if (Date.now() - lastEmit > 250) {
        lastEmit = Date.now();
        this.set({ status: "downloading", version, received, total });
      }
    };
  }

  /** The whole disk image: always works, but it's the full size of the app. */
  private async fullDownload(m: Manifest, work: string, staged: string) {
    const dmg = join(work, "Rig.dmg");
    await this.fetchTo(m.url, dmg, m.sha256, this.progress(m.version, m.size));
    const mount = join(work, "mnt");
    mkdirSync(mount, { recursive: true });
    await run("hdiutil", ["attach", "-quiet", "-nobrowse", "-readonly", "-mountpoint", mount, dmg]);
    try {
      await run("ditto", [join(mount, "Rig.app"), staged]);
    } finally {
      await run("hdiutil", ["detach", "-quiet", mount]).catch(() => {});
    }
    rmSync(dmg, { force: true });
  }

  /**
   * The small path: copy the running app (an instant clone on APFS), download only the packs whose
   * files differ, unpack them over the copy, delete files the new version dropped, then check every
   * file against the manifest. The result is byte for byte the released app, signature included.
   */
  private async applyPacks(m: Manifest, bundle: string, work: string, staged: string) {
    const files = m.files as ManifestFile[];
    // checkManifest already refused these; never delete or write outside the copy regardless.
    for (const f of files) if (!isSafeBundlePath(f.p)) throw new Error(`Unsafe path ${f.p}`);
    const needed: Pack[] = [];
    for (const p of m.packs as Pack[])
      if (
        !(await allMatch(
          bundle,
          files.filter((f) => f.pk === p.name),
        ))
      )
        needed.push(p);
    const total = needed.reduce((n, p) => n + p.size, 0);
    this.log(
      `Updating with ${needed.map((p) => p.name).join(", ") || "no"} pack(s): ${(total / 1e6).toFixed(1)} MB instead of ${(m.size / 1e6).toFixed(0)} MB`,
    );

    await run("cp", ["-cR", bundle, staged]).catch(() => run("ditto", [bundle, staged]));
    const tick = this.progress(m.version, total);
    for (const p of needed) {
      const archive = join(work, p.file);
      await this.fetchTo(p.url, archive, p.sha256, tick);
      // Remove the pack's old files first so a file can't survive as a stale symlink or directory.
      for (const f of files.filter((x) => x.pk === p.name))
        rmSync(join(staged, f.p), { recursive: true, force: true });
      await run("tar", ["-xzf", archive, "-C", staged]);
      rmSync(archive, { force: true });
    }

    // Drop what the new version no longer has, then verify everything.
    const want = new Set(files.map((f) => f.p));
    pruneExtra(staged, "", want);
    for (const f of files)
      if (!(await matches(staged, f))) throw new Error(`${f.p} doesn't match the release`);
    return needed.length ? `${(total / 1e6).toFixed(1)} MB download` : "no download";
  }

  /**
   * Swaps in the staged app once this process has exited, then (optionally) opens it.
   * Returns false when nothing is staged.
   */
  installOnExit(relaunch: boolean): boolean {
    // (Test feeds set with RIG_UPDATE_FEED never relaunch, so a test copy can't open the real Rig.)
    const bundle = currentBundle();
    if (!this.staged || !bundle) return false;
    const script = join(this.dir, "install.sh");
    writeFileSync(
      script,
      `#!/bin/sh
# Written by Rig's updater. Waits for Rig to quit, then replaces the app.
while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done
NEW=${q(this.staged.app)}
APP=${q(bundle)}
OLD="$APP.old"
rm -rf "$OLD"
if mv "$APP" "$OLD" && mv "$NEW" "$APP"; then
  rm -rf "$OLD"
  xattr -dr com.apple.quarantine "$APP" 2>/dev/null
else
  [ -d "$APP" ] || mv "$OLD" "$APP"
fi
${relaunch && !TEST_FEED ? 'open "$APP"' : ""}
rm -rf ${q(dirname(this.staged.app))}
`,
      { mode: 0o755 },
    );
    spawn("/bin/sh", [script], { detached: true, stdio: "ignore" }).unref();
    this.log(
      `Installing update ${this.staged.version}${relaunch ? " and relaunching" : " on quit"}`,
    );
    this.staged = null;
    return true;
  }

  /** Leftovers from an update that was staged but never installed. */
  cleanup() {
    if (existsSync(this.dir) && !this.staged) rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Single-quotes a path for /bin/sh. */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
