import { chmodSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { ServerMessage, TerminalInfo } from "@rigcode/contracts";
import type { IPty } from "node-pty";
import { vaultEnv } from "./vault.js";

const require = createRequire(import.meta.url);

/**
 * node-pty's helper sometimes loses its executable bit when installed (and spawning then fails
 * with "posix_spawnp failed"). Put it back once.
 */
let helperChecked = false;
function loadPty(): typeof import("node-pty") {
  const pty = require("node-pty") as typeof import("node-pty");
  if (!helperChecked && process.platform !== "win32") {
    helperChecked = true;
    try {
      const helper = join(
        dirname(require.resolve("node-pty/package.json")),
        "prebuilds",
        `${process.platform}-${process.arch}`,
        "spawn-helper",
      );
      if (!(statSync(helper).mode & 0o111)) chmodSync(helper, 0o755);
    } catch {}
  }
  return pty;
}

/**
 * The user's environment without what only Rig's own processes need: ELECTRON_RUN_AS_NODE would
 * break Electron apps started from the shell (like `code`), and npm_* comes from dev scripts.
 * Exported for tests.
 */
export function shellEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k === "ELECTRON_RUN_AS_NODE" || k.startsWith("npm_") || k.startsWith("RIG_")) continue;
    out[k] = v;
  }
  return out;
}

/** Kept per terminal so a reopened panel (or a reload) shows what was there. */
const SCROLLBACK = 256 * 1024;

type Term = {
  info: TerminalInfo;
  pty: IPty;
  buffer: string;
  pending: string;
  flush: NodeJS.Timeout | null;
};

/**
 * One shell per thread (or per project for threads without a worktree), running in the folder
 * the agent works in. Output is batched per frame-ish (16 ms) and broadcast to every window.
 */
export class Terminals {
  private terms = new Map<string, Term>();

  constructor(private broadcast: (msg: ServerMessage) => void) {}

  /** Opens the terminal for `key`, or returns the one already running, with its scrollback. */
  open(key: string, cwd: string, cols: number, rows: number): TerminalInfo & { buffer: string } {
    const existing = this.terms.get(key);
    if (existing) {
      existing.pty.resize(cols, rows);
      return { ...existing.info, buffer: existing.buffer };
    }
    const win = process.platform === "win32";
    const shell = win ? "powershell.exe" : process.env.SHELL || "/bin/zsh";
    const pty = loadPty().spawn(shell, win ? ["-NoLogo"] : ["-l"], {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      // node-pty's own conpty.dll (shipped in its prebuilds). Without it, closing a terminal
      // forks a helper script with Rig's executable, which needs the RunAsNode fuse the desktop
      // app turns off (apps/desktop/scripts/package.mjs).
      ...(win ? { useConptyDll: true } : {}),
      env: {
        ...shellEnv(),
        // The secrets saved in Rig for this folder's project, as agents get them.
        ...vaultEnv(cwd),
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        TERM_PROGRAM: "Rig",
        LANG: process.env.LANG || "en_US.UTF-8",
      },
    });
    const term: Term = {
      info: { id: key, cwd, shell, pid: pty.pid },
      pty,
      buffer: "",
      pending: "",
      flush: null,
    };
    pty.onData((data) => {
      term.buffer = (term.buffer + data).slice(-SCROLLBACK);
      term.pending += data;
      term.flush ??= setTimeout(() => {
        term.flush = null;
        const out = term.pending;
        term.pending = "";
        this.broadcast({ type: "terminal.output", id: key, data: out });
      }, 16);
    });
    pty.onExit(({ exitCode }) => {
      if (this.terms.get(key) !== term) return;
      this.terms.delete(key);
      if (term.flush) clearTimeout(term.flush);
      if (term.pending) this.broadcast({ type: "terminal.output", id: key, data: term.pending });
      this.broadcast({ type: "terminal.exit", id: key, code: exitCode });
    });
    this.terms.set(key, term);
    return { ...term.info, buffer: "" };
  }

  write(id: string, data: string) {
    this.terms.get(id)?.pty.write(data);
  }

  resize(id: string, cols: number, rows: number) {
    try {
      this.terms.get(id)?.pty.resize(cols, rows);
    } catch {} // the shell may have just exited
  }

  close(id: string) {
    const term = this.terms.get(id);
    if (!term) return;
    this.terms.delete(id);
    term.pty.kill();
    this.broadcast({ type: "terminal.exit", id, code: null });
  }

  /** Every terminal whose key starts with `prefix` (a thread or project being removed). */
  closeMatching(prefix: string) {
    for (const id of [...this.terms.keys()]) if (id.startsWith(prefix)) this.close(id);
  }

  shutdown() {
    for (const term of this.terms.values()) term.pty.kill();
    this.terms.clear();
  }
}
