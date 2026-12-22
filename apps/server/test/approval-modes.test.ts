import {
  claudeNeedsDangerousBypass,
  claudePermissionMode,
  codexThreadPolicy,
  cursorCliAutoEditsNotice,
  cursorCliUsesForce,
  modeAutoApprovesRequest,
} from "@rigcode/contracts";
import { describe, expect, it } from "vitest";

describe("approval modes", () => {
  it("auto_edits allows files, not commands", () => {
    expect(modeAutoApprovesRequest("auto_edits", { kind: "file" })).toBe(true);
    expect(modeAutoApprovesRequest("auto_edits", { toolName: "Write" })).toBe(true);
    expect(modeAutoApprovesRequest("auto_edits", { kind: "command" })).toBe(false);
    expect(modeAutoApprovesRequest("auto_edits", { toolName: "Bash" })).toBe(false);
    expect(modeAutoApprovesRequest("ask", { kind: "file" })).toBe(false);
    expect(modeAutoApprovesRequest("auto", { kind: "command" })).toBe(true);
    expect(modeAutoApprovesRequest("full", { kind: "command" })).toBe(true);
  });

  it("maps Codex thread policy by mode", () => {
    expect(codexThreadPolicy("ask")).toEqual({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    });
    expect(codexThreadPolicy("auto_edits")).toEqual({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    });
    expect(codexThreadPolicy("auto")).toEqual({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    });
    expect(codexThreadPolicy("full")).toEqual({
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
  });

  it("maps Cursor CLI force vs read-only", () => {
    expect(cursorCliUsesForce("ask")).toBe(false);
    expect(cursorCliUsesForce("auto_edits")).toBe(false);
    expect(cursorCliUsesForce("auto")).toBe(true);
    expect(cursorCliUsesForce("full")).toBe(true);
    expect(cursorCliAutoEditsNotice("auto_edits")).toMatch(/read-only/i);
    expect(cursorCliAutoEditsNotice("auto")).toBeNull();
  });

  it("maps Claude permission modes", () => {
    expect(claudePermissionMode("ask")).toBe("default");
    expect(claudePermissionMode("auto_edits")).toBe("acceptEdits");
    expect(claudePermissionMode("auto")).toBe("bypassPermissions");
    expect(claudeNeedsDangerousBypass("auto")).toBe(true);
    expect(claudeNeedsDangerousBypass("ask")).toBe(false);
  });
});
