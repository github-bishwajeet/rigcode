import { createHmac, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

/** Lets `rig-gh` (run by agents) ask this server for a bot token. Random per launch. */
export const AGENT_KEY = randomBytes(24).toString("base64url");

/**
 * `p` with symlinks resolved, so `project/link -> ../other-project` can't pass for a folder
 * inside the project. A path that doesn't exist yet resolves through its nearest existing parent.
 */
export function realPath(p: string): string {
  const abs = resolve(p);
  let head = abs;
  let tail = "";
  for (;;) {
    try {
      const r = realpathSync(head);
      return tail ? join(r, tail) : r;
    } catch {
      const up = dirname(head);
      if (up === head) return abs;
      tail = tail ? join(basename(head), tail) : basename(head);
      head = up;
    }
  }
}
const real = realPath;

const sign = (root: string) =>
  createHmac("sha256", AGENT_KEY).update(`rig-agent-root\0${root}`).digest("base64url");

/**
 * The `RIG_AGENT_KEY` for an agent started in `cwd` (its project or thread worktree). The key
 * names that folder and is signed with this launch's key, so an agent can only get bot tokens for
 * the repo it was started in, not for another Rig project it names. Agents that serve many
 * threads from one process (started in the home folder) get the launch key itself.
 */
export function agentKeyFor(cwd: string | undefined): string {
  if (!cwd) return AGENT_KEY;
  const root = real(cwd);
  if (root === real(homedir()) || root === sep) return AGENT_KEY;
  return `${sign(root)}.${Buffer.from(root).toString("base64url")}`;
}

/**
 * What a presented key allows: `{ root }` (only folders inside it), `{ root: null }` (the launch
 * key: any Rig folder), or null (not one of ours).
 */
export function agentKeyScope(key: string): { root: string | null } | null {
  const eq = (a: string, b: string) => {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return (
      x.length === y.length &&
      createHmac("sha256", "cmp")
        .update(x)
        .digest()
        .equals(createHmac("sha256", "cmp").update(y).digest())
    );
  };
  if (!key) return null;
  if (eq(key, AGENT_KEY)) return { root: null };
  const dot = key.indexOf(".");
  if (dot < 0) return null;
  let root: string;
  try {
    root = Buffer.from(key.slice(dot + 1), "base64url").toString();
  } catch {
    return null;
  }
  return root && eq(key.slice(0, dot), sign(root)) ? { root } : null;
}

/** Whether `cwd` (resolved through symlinks) is `root` or inside it. */
export function insideRoot(cwd: string, root: string): boolean {
  const at = real(cwd);
  return at === root || at.startsWith(root.endsWith(sep) ? root : root + sep);
}
