import { describe, expect, it } from "vitest";
import {
  isAuthFailure,
  jwtExpiredAt,
  providersFingerprint,
  rewriteAuthError,
} from "../src/providers/auth.js";

function fakeJwt(exp: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("auth failure detection", () => {
  it("spots expired and missing logins", () => {
    expect(isAuthFailure("401 Unauthorized")).toBe(true);
    expect(isAuthFailure("token expired")).toBe(true);
    expect(isAuthFailure("Not signed in")).toBe(true);
    expect(isAuthFailure("Login expired")).toBe(true);
    expect(isAuthFailure("Bedrock API key expired")).toBe(true);
    expect(isAuthFailure("authentication required")).toBe(true);
    expect(isAuthFailure("missing bearer token")).toBe(true);
    // Claude Code's own wording when it's signed out.
    expect(isAuthFailure("Invalid API key · Please run /login")).toBe(true);
    expect(isAuthFailure("OAuth token has expired. Please obtain a new token")).toBe(true);
    expect(isAuthFailure("The agent timed out")).toBe(false);
    expect(isAuthFailure("ENOENT: no such file")).toBe(false);
  });

  it("reads JWT exp without needing the network", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(jwtExpiredAt(fakeJwt(now - 60), now * 1000)).toBe(true);
    expect(jwtExpiredAt(fakeJwt(now + 3600), now * 1000)).toBe(false);
    expect(jwtExpiredAt("not-a-jwt")).toBeNull();
    expect(jwtExpiredAt("a.b.c")).toBeNull();
  });

  it("rewrites auth errors with a fix command once", () => {
    const once = rewriteAuthError("Claude", "claude auth login", "401 Unauthorized");
    expect(once).toContain("claude auth login");
    expect(once).toContain("401 Unauthorized");
    expect(rewriteAuthError("Claude", "claude auth login", once)).toBe(once);
    expect(rewriteAuthError("Claude", null, "file not found")).toBe("file not found");
  });

  it("fingerprints provider status for change detection", () => {
    const a = [
      { id: "claude", ready: true, signedIn: true as boolean | null, detail: null, fix: null },
    ];
    const b = [
      {
        id: "claude",
        ready: false,
        signedIn: false as boolean | null,
        detail: "Not signed in",
        fix: "claude auth login",
      },
    ];
    expect(providersFingerprint(a)).not.toBe(providersFingerprint(b));
    expect(providersFingerprint(a)).toBe(providersFingerprint([...a]));
  });
});
