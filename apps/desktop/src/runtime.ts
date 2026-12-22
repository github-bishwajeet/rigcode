import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * The Claude binary is half of Rig's size, so the app ships without it and downloads it the first
 * time it opens. Each build names the exact binary it was made with in runtime.json (written by
 * scripts/package.mjs); it's installed under <dataDir>/runtime/claude-<version>/ and only used once
 * its SHA-256 matches. Downloads go through Node, so macOS doesn't quarantine the binary.
 */

/** runtime.json inside the app. */
export type RuntimeSpec = {
  claude: {
    version: string;
    /** SHA-256 and size of the binary itself, whatever archive it came in. */
    sha256: string;
    size: number;
    /** Tried in order. `path` is the binary's path inside the archive. */
    sources: { url: string; path: string; size?: number }[];
  };
};

export type RuntimeState =
  | { status: "ready" }
  | { status: "downloading"; received: number; total: number }
  | { status: "installing" }
  | { status: "error"; message: string };

const MARKER = ".verified";

/** On-disk binary name — `claude.exe` on Windows, `claude` elsewhere. */
export function claudeBinaryName(spec?: RuntimeSpec | null): string {
  const fromSpec = spec?.claude.sources[0]?.path?.split(/[/\\]/).pop();
  if (fromSpec) return fromSpec;
  return process.platform === "win32" ? "claude.exe" : "claude";
}

export function readSpec(appDir: string): RuntimeSpec | null {
  try {
    return JSON.parse(readFileSync(join(appDir, "runtime.json"), "utf8")) as RuntimeSpec;
  } catch {
    return null;
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

export class Runtime {
  state: RuntimeState = { status: "ready" };
  private running: Promise<void> | null = null;

  constructor(
    private root: string,
    private spec: RuntimeSpec,
    private emit: (state: RuntimeState) => void,
    private log: (line: string) => void,
  ) {
    if (!Runtime.installed(root, spec))
      this.state = { status: "downloading", received: 0, total: 0 };
  }

  static dir(root: string, spec: RuntimeSpec) {
    return join(root, `claude-${spec.claude.version}`);
  }

  /** Where the server should look for the binary. */
  get claudePath() {
    return join(Runtime.dir(this.root, this.spec), claudeBinaryName(this.spec));
  }

  /** Whether this spec's binary is in place and was verified when it was installed. */
  static installed(root: string, spec: RuntimeSpec) {
    const dir = Runtime.dir(root, spec);
    const bin = claudeBinaryName(spec);
    try {
      return (
        readFileSync(join(dir, MARKER), "utf8").trim() === spec.claude.sha256 &&
        statSync(join(dir, bin)).size === spec.claude.size
      );
    } catch {
      return false;
    }
  }

  private set(state: RuntimeState) {
    this.state = state;
    this.emit(state);
  }

  /** Downloads the binary if it isn't installed. Safe to call again, e.g. to retry. */
  ensure(): Promise<void> {
    if (Runtime.installed(this.root, this.spec)) {
      this.set({ status: "ready" });
      this.removeOthers();
      return Promise.resolve();
    }
    this.running ??= install(this.root, this.spec, this.log, (s) => this.set(s))
      .then(() => {
        this.set({ status: "ready" });
        this.removeOthers();
      })
      .catch((err: Error) => {
        this.log(`Claude download failed: ${err.message}`);
        this.set({ status: "error", message: err.message });
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /** Older versions left behind by updates. */
  private removeOthers() {
    const keep = `claude-${this.spec.claude.version}`;
    try {
      for (const name of readdirSync(this.root))
        if (name !== keep) rmSync(join(this.root, name), { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Downloads, unpacks and verifies the binary from the first source that works, then moves it into
 * place. `onState` gets progress; also used by the updater to fetch a new version's binary before
 * the update is offered, so it's ready the moment the new version opens.
 */
export async function install(
  root: string,
  spec: RuntimeSpec,
  log: (line: string) => void,
  onState: (state: RuntimeState) => void,
): Promise<void> {
  if (Runtime.installed(root, spec)) return;
  const { claude } = spec;
  const work = join(root, `.download-${claude.version}`);
  const errors: string[] = [];
  for (const source of claude.sources) {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    try {
      log(`Downloading Claude ${claude.version} from ${source.url}`);
      const archive = join(work, "archive");
      const res = await fetch(source.url);
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get("content-length")) || source.size || 0;
      let received = 0;
      let last = 0;
      const body = Readable.fromWeb(res.body as never);
      body.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (Date.now() - last > 200) {
          last = Date.now();
          onState({ status: "downloading", received, total });
        }
      });
      await pipeline(body, createWriteStream(archive));
      onState({ status: "installing" });

      // macOS tar reads both .tar.xz and .tgz; Windows' own tar.exe reads .tar.gz (not .xz), which
      // is why Windows builds publish a .tar.gz. Windows uses that tar.exe by full path: a GNU tar
      // from Git or MSYS earlier on PATH reads "C:\…" as a remote host and fails.
      const out = join(work, "out");
      mkdirSync(out);
      const tar =
        process.platform === "win32"
          ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
          : "tar";
      await run(tar, ["-xf", archive, "-C", out, source.path]);
      rmSync(archive, { force: true });
      const bin = join(out, source.path);
      if (statSync(bin).size !== claude.size || (await sha256File(bin)) !== claude.sha256)
        throw new Error("the download didn't match the expected file");
      if (process.platform !== "win32") chmodSync(bin, 0o755);

      const dir = Runtime.dir(root, spec);
      const destName = claudeBinaryName(spec);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      renameSync(bin, join(dir, destName));
      writeFileSync(join(dir, MARKER), `${claude.sha256}\n`);
      rmSync(work, { recursive: true, force: true });
      log(`Claude ${claude.version} installed`);
      return;
    } catch (err) {
      errors.push(`${new URL(source.url).host}: ${(err as Error).message}`);
      log(`Claude download from ${source.url} failed: ${(err as Error).message}`);
    }
  }
  rmSync(work, { recursive: true, force: true });
  throw new Error(`Couldn't download Claude (${errors.join("; ")})`);
}
