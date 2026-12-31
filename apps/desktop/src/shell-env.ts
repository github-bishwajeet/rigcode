import { execFile } from "node:child_process";
import { homedir } from "node:os";

const MARKER = "__RIG_ENV_MARKER__";

/**
 * Apps launched from the Dock/Finder don't get your terminal's environment (PATH, AWS/Bedrock
 * settings, ANTHROPIC_API_KEY…). Read it from a login shell, the way code editors do.
 */
export function loadShellEnv(timeoutMs = 10_000): Promise<NodeJS.ProcessEnv> {
  const fallbackPath = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    `${homedir()}/.local/bin`,
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
  const fallback = { ...process.env, PATH: `${process.env.PATH ?? ""}:${fallbackPath}` };
  if (process.platform === "win32") return Promise.resolve(process.env);

  const shell = process.env.SHELL || "/bin/zsh";
  return new Promise((resolve) => {
    execFile(
      shell,
      ["-ilc", `printf '${MARKER}'; env -0; printf '${MARKER}'`],
      {
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, DISABLE_AUTO_UPDATE: "true" },
      },
      (err, stdout) => {
        const parts = String(stdout ?? "").split(MARKER);
        if (err || parts.length < 3) return resolve(fallback);
        const env: NodeJS.ProcessEnv = {};
        for (const entry of (parts[1] ?? "").split("\0")) {
          const i = entry.indexOf("=");
          if (i > 0) env[entry.slice(0, i)] = entry.slice(i + 1);
        }
        resolve({ ...process.env, ...env });
      },
    );
  });
}
