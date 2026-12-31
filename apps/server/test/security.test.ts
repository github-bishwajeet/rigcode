import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import { scrubCrashText, scrubStack } from "@rigcode/contracts";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { verifyClerkJwtClaims } from "../src/clerk-auth.js";
import { createHttpApp, setOwnPort } from "../src/http.js";
import { LOCAL_KEY } from "../src/local-key.js";
import { Orchestrator } from "../src/orchestrator.js";
import { fakeProvider } from "../src/providers/fake.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { Store } from "../src/store.js";

const closers: (() => void)[] = [];
afterEach(() => {
  for (const f of closers.splice(0)) f();
});
beforeAll(() => {
  process.env.RIG_DATA_DIR = mkdtempSync(join(tmpdir(), "rig-sec-data-"));
});

async function start() {
  const store = new Store(join(mkdtempSync(join(tmpdir(), "rig-sec-")), "t.db"));
  let orch!: Orchestrator;
  const { app, injectWebSocket, broadcast } = createHttpApp({
    store,
    getOrchestrator: () => orch,
    info: { version: "test", pid: process.pid, dataDir: "", warnings: [] },
    serveWeb: false,
  });
  orch = new Orchestrator(store, new ProviderRegistry({ claude: fakeProvider }, []), broadcast);
  const server = createAdaptorServer({ fetch: app.fetch });
  injectWebSocket(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => server.close());
  const port = (server.address() as AddressInfo).port;
  setOwnPort(port);
  closers.push(() => setOwnPort(0));
  return { port, orch };
}

describe("a web page can't reach Rig through 127.0.0.1", () => {
  it("refuses requests another site set off, allows Rig's own page", async () => {
    const { port } = await start();
    const get = (site?: string) =>
      fetch(`http://127.0.0.1:${port}/__rig/server`, {
        headers: { "x-rig-local-key": LOCAL_KEY, ...(site ? { "sec-fetch-site": site } : {}) },
      }).then((r) => r.status);
    expect(await get("cross-site")).toBe(403);
    expect(await get("same-site")).toBe(403);
    expect(await get("same-origin")).toBe(200);
    expect(await get("none")).toBe(200); // typed into the address bar, or opened by Rig
    expect(await get()).toBe(200); // not a browser
  });

  it("serves files sandboxed, so an SVG or HTML file can't run scripts as Rig", async () => {
    const { port } = await start();
    const dir = mkdtempSync(join(tmpdir(), "rig-sec-files-"));
    const svg = join(dir, "x.svg");
    writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const r = await fetch(
      `http://127.0.0.1:${port}/__rig/local-file?path=${encodeURIComponent(svg)}&key=${LOCAL_KEY}`,
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toMatch(/^sandbox;/);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("only lets Rig's own origin open the socket", async () => {
    const { port } = await start();
    const opens = (origin: string) =>
      new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?key=${LOCAL_KEY}`, {
          headers: { origin },
        } as never);
        ws.onopen = () => {
          ws.close();
          resolve(true);
        };
        ws.onerror = () => resolve(false);
      });
    expect(await opens(`http://127.0.0.1:${port}`)).toBe(true);
    expect(await opens("http://localhost:3999")).toBe(false);
    expect(await opens("null")).toBe(false);
  });
});

describe("Rig account sign-ins", () => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const forged = (claims: Record<string, unknown>, kid = "ins_3NQ6xetSEOUD5mUdnPFr0w1FiOO") => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const data = `${b64({ alg: "RS256", kid })}.${b64(claims)}`;
    return `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
  };
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: "user_x", iss: "https://clerk.jeetstack.com", exp: now + 60 };

  it("refuses a token not signed by Rig's Clerk instance", async () => {
    expect(await verifyClerkJwtClaims(forged(claims))).toBeNull();
    expect(await verifyClerkJwtClaims(`${b64({ alg: "none" })}.${b64(claims)}.`)).toBeNull();
    expect(await verifyClerkJwtClaims("not-a-jwt")).toBeNull();
  });

  it("won't link an account from a token it can't verify", async () => {
    const { orch } = await start();
    await expect(
      orch.handle({ type: "account.link", clerkJwt: forged(claims), userId: "user_x" }),
    ).rejects.toThrow(/Sign in again/);
  });

  it("won't change the account without a verified sign-in", async () => {
    const { orch } = await start();
    await expect(
      orch.handle({ type: "account.setPassword", password: "hunter2hunter2" }),
    ).rejects.toThrow();
  });
});

describe("pairing secrets", () => {
  it("go only to this computer's window", async () => {
    const { orch } = await start();
    const local = (await orch.handle({ type: "pairing.status" }, { local: true })) as {
      token?: string;
    };
    const phone = (await orch.handle({ type: "pairing.status" }, { local: false })) as {
      token?: string;
    };
    expect(local.token).toBeTruthy();
    expect(phone.token).toBeUndefined();
  });
});

describe("crash reports", () => {
  it("leave out paths, names, emails and keys", () => {
    const home = homedir();
    const text = scrubCrashText(
      `ENOENT: open '${home}/secret-project/a.ts' for me@example.com token ghp_abcdefghijklmnopqrstuvwxyz0123456789 https://x.dev/cb?code=123`,
      home,
    );
    expect(text).not.toContain(home);
    expect(text).not.toContain("me@example.com");
    expect(text).not.toContain("ghp_");
    expect(text).not.toContain("code=123");
    expect(text).toContain("~/secret-project");
  });

  it("keeps only file names in stack frames", () => {
    const stack = `Error: boom\n    at run (/Users/someone/work/app/server/index.mjs:10:5)\n    at /Users/someone/x.js:1:2`;
    const out = scrubStack(stack, "/Users/someone");
    expect(out).toBe("at run (index.mjs:10:5)\nat x.js:1:2");
  });
});
