import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

process.env.RIG_DATA_DIR = mkdtempSync(join(tmpdir(), "rig-ghapp-"));
const { GitHubApp, withRigFooter, withTrailer } = await import("../src/github-app.js");

const T = "Co-authored-by: rig-code[bot] <1+rig-code[bot]@users.noreply.github.com>";

describe("commit credit", () => {
  it("adds the trailer once, after a blank line", () => {
    expect(withTrailer("Fix it", T)).toBe(`Fix it\n\n${T}`);
    expect(withTrailer(`Fix it\n\n${T}`, T)).toBe(`Fix it\n\n${T}`);
  });

  it("joins trailers already at the end", () => {
    const msg = "Fix it\n\nLonger body.\n\nCo-Authored-By: Claude <noreply@anthropic.com>";
    expect(withTrailer(msg, T)).toBe(`${msg}\n${T}`);
  });

  it("keeps a one-line message that looks like a trailer as the subject", () => {
    expect(withTrailer("docs: fix typo", T)).toBe(`docs: fix typo\n\n${T}`);
  });

  it("adds the Rig footer to pull requests once", () => {
    expect(withRigFooter("Body")).toBe("Body\n\nMade with [Rig](https://jeetstack.com/rig)");
    expect(withRigFooter(withRigFooter("Body"))).toBe(withRigFooter("Body"));
    expect(withRigFooter("")).toBe("Made with [Rig](https://jeetstack.com/rig)");
  });
});

describe("bot tokens", () => {
  let calls: string[];
  const respond = (routes: Record<string, () => Response>) =>
    (async (url: string | URL) => {
      const u = String(url);
      calls.push(u);
      const hit = Object.entries(routes).find(([k]) => u.endsWith(k));
      return hit ? hit[1]() : new Response("{}", { status: 404 });
    }) as typeof fetch;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  beforeEach(() => {
    calls = [];
    new GitHubApp().disconnect();
  });

  it("does nothing until someone signs in", async () => {
    const app = new GitHubApp(respond({}));
    expect(await app.botToken("me/repo")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("starts the device sign-in and shows the code to enter", async () => {
    const app = new GitHubApp(
      respond({
        "/login/device/code": () =>
          json({
            device_code: "d",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 5,
          }),
      }),
    );
    const started = await app.connect();
    expect(started.pending).toMatchObject({ userCode: "ABCD-1234", error: null });
    expect(started.connected).toBe(false);
    app.disconnect(); // stops the polling
    expect(app.status().pending).toBeNull();
  });

  it("remembers repos without the app for a while", async () => {
    const app = new GitHubApp(
      respond({ "/token": () => json({ error: "not-installed", installUrl: "x" }) }),
    );
    (app as unknown as { save: (s: object) => void }).save({ token: "ghu_x" });
    expect(await app.botToken("me/repo")).toBeNull();
    expect(await app.botToken("me/repo")).toBeNull();
    expect(calls.filter((c) => c.endsWith("/token"))).toHaveLength(1);
  });

  it("returns and caches an installation token", async () => {
    const app = new GitHubApp(
      respond({
        "/token": () =>
          json({ token: "ghs_bot", expiresAt: new Date(Date.now() + 3600e3).toISOString() }),
      }),
    );
    (app as unknown as { save: (s: object) => void }).save({ token: "ghu_x" });
    expect(await app.botToken("me/repo")).toBe("ghs_bot");
    expect(await app.botToken("me/repo")).toBe("ghs_bot");
    expect(calls.filter((c) => c.endsWith("/token"))).toHaveLength(1);
  });

  it("signs out when GitHub no longer accepts the sign-in", async () => {
    const app = new GitHubApp(respond({ "/token": () => json({ error: "unauthorized" }, 401) }));
    (app as unknown as { save: (s: object) => void }).save({ token: "ghu_x" });
    expect(await app.botToken("me/repo")).toBeNull();
    expect(app.connected).toBe(false);
  });

  it("keeps the commit credit choice after signing out", () => {
    const app = new GitHubApp(respond({}));
    app.setCredit(false);
    app.disconnect();
    expect(new GitHubApp().credit).toBe(false);
    app.setCredit(true);
  });
});
