import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { agentEnv } from "../guard.js";
import { spawnTarget } from "./win-spawn.js";

/** Lines longer than this are dropped (protects memory from a runaway agent). */
export const MAX_LINE_BYTES = 16 * 1024 * 1024;
const STDERR_LINES = 200;

export type ExitInfo = { code: number | null; signal: NodeJS.Signals | null };

export type AgentProcessOptions = {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onLine: (line: string) => void;
  /** Called for lines over MAX_LINE_BYTES or other stream problems. */
  onWarning?: (message: string) => void;
  /**
   * stdin handling. Default `"pipe"` (JSON-RPC agents write commands).
   * Use `"ignore"` for CLIs that take the prompt as an argv and hang if stdin
   * stays an open pipe (e.g. cursor-agent print mode).
   */
  stdin?: "pipe" | "ignore";
};

/** Every live agent process group, so the server can kill them all on exit. */
const live = new Set<AgentProcess>();
let onLiveChange: ((procs: { pid: number; command: string }[]) => void) | null = null;
const notifyLive = () => onLiveChange?.([...live].map((p) => ({ pid: p.pid, command: p.command })));

/**
 * A long-running agent CLI speaking a line-based protocol on stdout.
 * Runs in its own process group so stopping it also stops the shells and commands it started.
 */
export class AgentProcess {
  readonly pid: number;
  readonly command: string;
  readonly exited: Promise<ExitInfo>;
  private child: ChildProcess;
  private stderrLines: string[] = [];
  private exitInfo: ExitInfo | null = null;

  constructor(opts: AgentProcessOptions) {
    this.command = opts.command;
    const stdin = opts.stdin ?? "pipe";
    const target = spawnTarget(opts.command, opts.args);
    this.child = spawn(target.command, target.args, {
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      cwd: opts.cwd,
      env: agentEnv(opts.env ?? process.env, {}, opts.cwd),
      stdio: [stdin, "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.exited = new Promise<ExitInfo>((resolve) => {
      let settled = false;
      const done = (info: ExitInfo) => {
        if (settled) return;
        settled = true;
        this.exitInfo = info;
        if (live.delete(this)) notifyLive();
        resolve(info);
      };
      this.child.once("error", (err) => {
        this.pushStderr(err.message);
        done({ code: -1, signal: null });
      });
      // "exit" can fire before the last stdout lines are read: wait for the stream to end,
      // but not forever (a leftover grandchild may keep the pipe open).
      let stdoutEnded = false;
      let onEnded: (() => void) | null = null;
      this.child.stdout?.once("close", () => {
        stdoutEnded = true;
        onEnded?.();
      });
      this.child.once("exit", (code, signal) => {
        if (stdoutEnded || !this.child.stdout) return done({ code, signal });
        const t = setTimeout(() => done({ code, signal }), 500);
        onEnded = () => {
          clearTimeout(t);
          done({ code, signal });
        };
      });
    });
    this.pid = this.child.pid ?? -1;
    if (this.child.pid) {
      live.add(this);
      notifyLive();
    }

    const out = lineSplitter(opts.onLine, (m) => opts.onWarning?.(m));
    this.child.stdout?.on("data", out);
    this.child.stdout?.on("end", () => out.flush());
    const err = lineSplitter(
      (l) => this.pushStderr(l),
      () => {},
    );
    this.child.stderr?.on("data", err);
    this.child.stderr?.on("end", () => err.flush());
    // Writing to a dead process must not crash the server.
    this.child.stdin?.on("error", () => {});
  }

  get running() {
    return this.exitInfo === null;
  }

  /** Last lines the agent printed to stderr, for error messages. */
  stderrTail(lines = 8) {
    return this.stderrLines.slice(-lines).join("\n").trim();
  }

  write(line: string): boolean {
    if (!this.running || !this.child.stdin?.writable) return false;
    this.child.stdin.write(`${line}\n`);
    return true;
  }

  /** SIGTERM the group, then SIGKILL if it hasn't exited after `graceMs`. */
  async stop(graceMs = 3000): Promise<ExitInfo> {
    if (!this.running) return this.exited;
    this.child.stdin?.end();
    this.signal("SIGTERM");
    const timer = setTimeout(() => this.signal("SIGKILL"), graceMs);
    const info = await this.exited;
    clearTimeout(timer);
    // The leader may exit while children it started are still alive.
    this.signal("SIGKILL");
    return info;
  }

  private signal(sig: NodeJS.Signals) {
    if (this.pid <= 0) return;
    try {
      if (process.platform === "win32") killTreeWindows(this.pid, sig);
      else process.kill(-this.pid, sig);
    } catch {
      // Already gone.
    }
  }

  private pushStderr(line: string) {
    this.stderrLines.push(line);
    if (this.stderrLines.length > STDERR_LINES) this.stderrLines.shift();
  }

  /** Synchronously kills every agent process group. Safe to call from an exit handler. */
  static killAll() {
    for (const p of live) p.signal("SIGKILL");
    live.clear();
  }

  static livePids(): number[] {
    return [...live].map((p) => p.pid);
  }

  /** Lets the server persist live PIDs so a crashed server's agents can be cleaned up on boot. */
  static setLiveListener(fn: typeof onLiveChange) {
    onLiveChange = fn;
  }
}

/**
 * npm CLIs on Windows are `.cmd` shims: the child is cmd.exe and the agent runs under it, so
 * killing the child alone leaves the agent running. taskkill /T ends the whole tree. SIGTERM
 * asks politely first (no /F); anything else forces it. Synchronous so killAll works on exit.
 */
export function killTreeWindows(pid: number, sig: NodeJS.Signals, run = spawnSync) {
  const args = ["/pid", String(pid), "/T", ...(sig === "SIGTERM" ? [] : ["/F"])];
  run("taskkill", args, { stdio: "ignore", windowsHide: true, timeout: 5_000 });
}

/** Splits a byte stream into lines, handling partial chunks, CRLF, and oversized lines. */
export function lineSplitter(onLine: (line: string) => void, onWarning: (msg: string) => void) {
  let buf = "";
  let skipping = false;
  // Decode across chunks: a multi-byte character can be split between two reads.
  const decoder = new StringDecoder("utf8");
  const feed = (chunk: Buffer | string) => {
    buf += typeof chunk === "string" ? chunk : decoder.write(chunk);
    for (;;) {
      const i = buf.indexOf("\n");
      if (i < 0) break;
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (skipping) {
        skipping = false;
        continue;
      }
      if (line.length) onLine(line);
    }
    if (buf.length > MAX_LINE_BYTES) {
      onWarning(`Dropped an output line larger than ${MAX_LINE_BYTES} bytes`);
      buf = "";
      skipping = true;
    }
  };
  /** Emits a final line that had no trailing newline. */
  const flush = () => {
    buf += decoder.end();
    const line = buf.replace(/\r$/, "");
    buf = "";
    if (line.length && !skipping) onLine(line);
    skipping = false;
  };
  return Object.assign(feed, { flush });
}
