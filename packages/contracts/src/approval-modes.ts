export const APPROVAL_MODE_VALUES = ["ask", "auto_edits", "auto", "full"] as const;
export type ApprovalModeValue = (typeof APPROVAL_MODE_VALUES)[number];

export const APPROVAL_MODE_LABELS: Record<ApprovalModeValue, string> = {
  ask: "Ask first",
  auto_edits: "Auto-approve edits",
  auto: "Auto-approve",
  full: "Full access",
};

export const APPROVAL_MODE_HINTS: Record<ApprovalModeValue, string> = {
  ask: "Ask before edits, commands, and other risky actions.",
  auto_edits: "Approve file edits automatically; still ask for commands and network when possible.",
  auto: "Run edits and commands without asking.",
  full: "Maximum autonomy (strongest sandbox / policy the agent supports).",
};

/** Modes shown in the UI for agents without per-tool approvals (e.g. Cursor CLI). */
export const APPROVAL_MODES_CURSOR_CLI: ApprovalModeValue[] = ["ask", "auto_edits", "auto", "full"];

/** Modes for agents that surface per-tool approvals through Rig. */
export const APPROVAL_MODES_PER_TOOL: ApprovalModeValue[] = ["ask", "auto_edits", "auto", "full"];

export function modeAutoApprovesAll(mode: ApprovalModeValue): boolean {
  return mode === "auto" || mode === "full";
}

const FILE_TOOLS = new Set(["Write", "Edit", "NotebookEdit", "MultiEdit", "StrReplace", "Delete"]);

export function modeAutoApprovesRequest(
  mode: ApprovalModeValue,
  req: { kind?: "command" | "file" | "permission" | "question" | "other"; toolName?: string },
): boolean {
  if (modeAutoApprovesAll(mode)) return true;
  if (mode !== "auto_edits") return false;
  if (req.kind === "file") return true;
  if (req.kind === "command" || req.kind === "permission" || req.kind === "question") return false;
  if (req.toolName && FILE_TOOLS.has(req.toolName)) return true;
  return false;
}

/** Headless Cursor: only --force vs read-only; partial auto-edit isn't available. */
export function cursorCliUsesForce(mode: ApprovalModeValue): boolean {
  return mode === "auto" || mode === "full";
}

export function cursorCliAutoEditsNotice(mode: ApprovalModeValue): string | null {
  if (mode !== "auto_edits") return null;
  return "Cursor's headless CLI can't auto-approve only edits. Running read-only (Ask first) instead — pick Auto-approve or Full access to allow changes.";
}

export type CodexThreadPolicy = { approvalPolicy: "on-request" | "never"; sandbox: string };

export function codexThreadPolicy(mode: ApprovalModeValue): CodexThreadPolicy {
  switch (mode) {
    case "full":
      return { approvalPolicy: "never", sandbox: "danger-full-access" };
    // Auto: sandboxed, but Codex still asks when it needs out (git commit, since it keeps .git
    // read-only, or the network), and Rig answers yes without showing it. With "never" those
    // steps just failed.
    case "auto":
    case "auto_edits":
    case "ask":
    default:
      return { approvalPolicy: "on-request", sandbox: "workspace-write" };
  }
}

export type ClaudePermissionMode = "default" | "acceptEdits" | "bypassPermissions";

export function claudePermissionMode(mode: ApprovalModeValue): ClaudePermissionMode {
  switch (mode) {
    case "auto_edits":
      return "acceptEdits";
    case "auto":
    case "full":
      return "bypassPermissions";
    default:
      return "default";
  }
}

export function claudeNeedsDangerousBypass(mode: ApprovalModeValue): boolean {
  return mode === "auto" || mode === "full";
}
