import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import {
  ACK,
  DATA,
  frame,
  fromBase64Url,
  HELLO,
  RelaySession,
  randomBytes,
} from "@rigcode/contracts/relay";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { clearAccount, linkAccount } from "../src/account.js";
import { AGENT_KEY, agentKeyFor, agentKeyScope, insideRoot } from "../src/agent-key.js";
import { accountHash, createHttpApp, setOwnPort } from "../src/http.js";
import { LOCAL_KEY } from "../src/local-key.js";
import { Orchestrator } from "../src/orchestrator.js";
import {
  ensurePairingFile,
  loadPairing,
  setPairingEnabled,
  setRelayEnabled,
} from "../src/pairing.js";
import { fakeProvider } from "../src/providers/fake.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { Store } from "../src/store.js";

const closers: (() => void)[] = [];
afterEach(() => {
  for (const f of closers.splice(0)) f();
});
beforeAll(() => {
  process.env.RIG_DATA_DIR = mkdtempSync(join(tmpdir(), "rig-local-auth-"));
  ensurePairingFile();
  setPairingEnabled(true);
});

async function start() {
  const store = new Store(join(mkdtempSync(join(tmpdir(), "rig-la-")), "t.db"));
  let orch!: Orchestrator;
  const { app, injectWebSocket, broadcast, attachClient, disconnectRemote } = createHttpApp({
    store,
    getOrchestrator: () => orch,
    info: { version: "test", pid: process.pid, dataDir: "", warnings: [] },
    serveWeb: false,
  });
  orch = new Orchestrator(store, new ProviderRegistry({ claude: fakeProvider }, []), broadcast);
  orch.disconnectRemote = disconnectRemote;
  const server = createAdaptorServer({ fetch: app.fetch });
  injectWebSocket(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => server.close());
  const port = (server.address() as AddressInfo).port;
  setOwnPort(port);
  closers.push(() => setOwnPort(0));
  return { port, orch, app, attachClient };
}

/** Whether a WebSocket to `url` opens. */
const opens = (url: string, headers: Record<string, string> = {}) =>
  new Promise<boolean>((resolve) => {
    const ws = new WebSocket(url, { headers } as never);
    ws.onopen = () => {
      ws.close();
      resolve(true);
    };
    ws.onerror = () => resolve(false);
  });

describe("this computer's window key", () => {
  it("is required on loopback for the socket and every /__rig route", async () => {
    const { port } = await start();
    const base = `http://127.0.0.1:${port}`;
    // Any program on this computer can reach 127.0.0.1: without the key it gets nothing.
    expect(await opens(`ws://127.0.0.1:${port}/ws`)).toBe(false);
    expect(await opens(`ws://127.0.0.1:${port}/ws?key=wrong`)).toBe(false);
    expect((await fetch(`${base}/__rig/server`)).status).toBe(401);
    expect((await fetch(`${base}/__rig/attachments/x.png`)).status).toBe(401);
    expect((await fetch(`${base}/__rig/local-file?path=/etc/hosts`)).status).toBe(401);
    // Rig's own window has it.
    expect(await opens(`ws://127.0.0.1:${port}/ws?key=${LOCAL_KEY}`)).toBe(true);
    const ok = await fetch(`${base}/__rig/server`, { headers: { "x-rig-local-key": LOCAL_KEY } });
    expect(ok.status).toBe(200);
    // Health stays open (another Rig checks it before taking over the port); it holds no secrets.
    expect((await fetch(`${base}/__rig/health`)).status).toBe(200);
  });

  it("isn't enough from another origin", async () => {
    const { port } = await start();
    expect(
      await opens(`ws://127.0.0.1:${port}/ws?key=${LOCAL_KEY}`, {
        origin: "http://127.0.0.1:3000",
      }),
    ).toBe(false);
  });

  it("refuses the old pairing-code and account sign-ins from the network", async () => {
    const { app } = await start();
    // app.request has no socket address: it stands for a request from another device.
    const token = loadPairing().token;
    expect((await app.request(`/ws?token=${token}`)).status).toBe(403);
    expect((await app.request(`/__rig/server?token=${token}`)).status).toBe(403);
    expect((await app.request(`/__rig/server?key=${LOCAL_KEY}`)).status).toBe(403);
  });
});

describe("what the network sees", () => {
  it("discovery doesn't name the linked account", async () => {
    const { port } = await start();
    linkAccount({ userId: "user_secret123", email: "me@example.com" });
    closers.push(() => clearAccount());
    const body = (await (await fetch(`http://127.0.0.1:${port}/__rig/discover`)).json()) as {
      accountUserId: unknown;
      accountEmail: unknown;
      accountMatch: { salt: string; hash: string };
    };
    expect(JSON.stringify(body)).not.toContain("user_secret123");
    expect(body.accountUserId).toBeNull();
    expect(body.accountEmail).toBeNull();
    expect(body.accountMatch.hash).toBe(accountHash(body.accountMatch.salt, "user_secret123"));
    const again = (await (await fetch(`http://127.0.0.1:${port}/__rig/discover`)).json()) as {
      accountMatch: { hash: string };
    };
    expect(again.accountMatch.hash).not.toBe(body.accountMatch.hash); // can't be tracked
  });
});

/** A phone on the Wi‑Fi: the LAN handshake, by hand. */
function lanClient(port: number, secret: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/lan`);
  ws.binaryType = "arraybuffer";
  const nonce = randomBytes(32);
  const received: Record<string, unknown>[] = [];
  let session: RelaySession | null = null;
  let chain = Promise.resolve();
  const closed = new Promise<void>((r) => ws.addEventListener("close", () => r()));
  ws.onopen = () => ws.send(frame(HELLO, nonce));
  ws.onmessage = (e) => {
    const buf = new Uint8Array(e.data as ArrayBuffer);
    chain = chain.then(async () => {
      if (!session) {
        expect(buf[0]).toBe(ACK);
        session = await RelaySession.create(
          fromBase64Url(secret),
          nonce,
          buf.slice(1),
          "client",
          "lan",
        );
        ws.send(await session.seal("hello"));
        return;
      }
      expect(buf[0]).toBe(DATA);
      received.push(JSON.parse(await session.open(buf)));
    });
  };
  closers.push(() => ws.close());
  const send = async (msg: unknown) => {
    if (!session) throw new Error("no session");
    ws.send(await session.seal(JSON.stringify(msg)));
  };
  const waitFor = async (pred: (m: Record<string, unknown>) => boolean, ms = 3000) => {
    for (let i = 0; i < ms / 10; i++) {
      const m = received.find(pred);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("timed out");
  };
  return { ws, received, send, waitFor, closed };
}

describe("phones on the Wi‑Fi (end to end)", () => {
  it("connects with the LAN secret and gets answers", async () => {
    const { port } = await start();
    const c = lanClient(port, loadPairing().lanSecret as string);
    expect(await c.waitFor((m) => m.type === "snapshot")).toBeTruthy();
    await c.send({ id: "1", command: { type: "pairing.status" } });
    const ack = (await c.waitFor((m) => m.type === "ack" && m.id === "1")) as {
      ok: boolean;
      result: { token?: string; pairUrl?: string };
    };
    expect(ack.ok).toBe(true);
    // A phone never gets the pairing code, the pairing link or the LAN secret back.
    expect(ack.result.token).toBeUndefined();
    expect(ack.result.pairUrl).toBeUndefined();
  });

  it("also takes the relay secret (phones paired before LAN secrets existed)", async () => {
    setRelayEnabled(true);
    const { port } = await start();
    const c = lanClient(port, loadPairing().relay?.secret as string);
    expect(await c.waitFor((m) => m.type === "snapshot")).toBeTruthy();
  });

  it("a wrong secret gets nothing and is disconnected", async () => {
    const { port } = await start();
    const c = lanClient(port, Buffer.from(randomBytes(32)).toString("base64url"));
    await c.closed;
    expect(c.received).toEqual([]);
  });

  it("an impostor computer can't open the phone's session", async () => {
    // The phone's view: an ACK keyed with another secret never yields a frame it can open.
    const real = randomBytes(32);
    const fake = randomBytes(32);
    const cn = randomBytes(32);
    const hn = randomBytes(32);
    const phone = await RelaySession.create(real, cn, hn, "client", "lan");
    const impostor = await RelaySession.create(fake, cn, hn, "host", "lan");
    await expect(phone.open(await impostor.seal("snapshot"))).rejects.toThrow();
    // …and LAN keys never match relay keys for the same secret.
    const relayHost = await RelaySession.create(real, cn, hn, "host", "relay");
    await expect(phone.open(await relayHost.seal("x"))).rejects.toThrow();
  });
});

describe("New code and signing out", () => {
  it("disconnect phones that are already connected, but not this computer's window", async () => {
    const { port, orch } = await start();
    const phone = lanClient(port, loadPairing().lanSecret as string);
    await phone.waitFor((m) => m.type === "snapshot");
    const window = new WebSocket(`ws://127.0.0.1:${port}/ws?key=${LOCAL_KEY}`);
    await new Promise((r) => (window.onopen = r));
    closers.push(() => window.close());
    let windowClosed = false;
    window.onclose = () => (windowClosed = true);

    const before = loadPairing();
    await orch.handle({ type: "pairing.rotateToken" }, { local: true, via: "local" });
    await phone.closed;
    const after = loadPairing();
    expect(after.token).not.toBe(before.token);
    expect(after.lanSecret).not.toBe(before.lanSecret);
    // The old secret no longer works.
    const stale = lanClient(port, before.lanSecret as string);
    await stale.closed;
    expect(stale.received).toEqual([]);

    // Signing out drops phones too.
    const again = lanClient(port, after.lanSecret as string);
    await again.waitFor((m) => m.type === "snapshot");
    await orch.handle({ type: "account.unlink" }, { local: true, via: "local" });
    await again.closed;

    await new Promise((r) => setTimeout(r, 50));
    expect(windowClosed).toBe(false);
  });

  it("closes relay channels through their own close", async () => {
    const { attachClient, orch } = await start();
    let closed = 0;
    attachClient({ send: () => {}, close: () => closed++ }, "relay");
    attachClient({ send: () => {}, close: () => closed++ }, "local");
    await orch.handle({ type: "account.unlink" }, { local: true, via: "local" });
    expect(closed).toBe(1);
  });
});

describe("pairing status", () => {
  it("gives each kind of client only what it should have", async () => {
    setRelayEnabled(true);
    const { orch } = await start();
    type S = { token?: string; pairUrl?: string; relay?: { room?: string; secret?: string } };
    const local = (await orch.handle({ type: "pairing.status" }, { local: true })) as S;
    const paired = (await orch.handle(
      { type: "pairing.status" },
      { local: false, via: "lan" },
    )) as S;
    const none = (await orch.handle({ type: "pairing.status" }, { local: false })) as S;
    expect(local.token).toBeTruthy();
    expect(local.relay?.secret).toBeTruthy();
    if (local.pairUrl) expect(local.pairUrl).toContain(`lan=${loadPairing().lanSecret}`);
    expect(paired.token).toBeUndefined();
    expect(paired.pairUrl).toBeUndefined();
    expect(paired.relay?.secret).toBe(local.relay?.secret);
    expect(none.token).toBeUndefined();
    expect(none.relay?.secret).toBeUndefined();
  });
});

describe("rig-gh keys", () => {
  it("bind an agent to the folder it was started in", () => {
    const root = mkdtempSync(join(tmpdir(), "rig-agent-"));
    const a = join(root, "a");
    const b = join(root, "b");
    mkdirSync(join(a, "src"), { recursive: true });
    mkdirSync(b);
    symlinkSync(b, join(a, "link-to-b"));
    const key = agentKeyFor(a);
    const scope = agentKeyScope(key);
    expect(scope?.root).toBeTruthy();
    expect(insideRoot(join(a, "src"), scope?.root as string)).toBe(true);
    expect(insideRoot(b, scope?.root as string)).toBe(false);
    expect(insideRoot(join(a, "link-to-b"), scope?.root as string)).toBe(false);
    // A key naming another folder without this launch's signature is worthless.
    const forged = `${key.split(".")[0]}.${Buffer.from(b).toString("base64url")}`;
    expect(agentKeyScope(forged)).toBeNull();
    expect(agentKeyScope("nope")).toBeNull();
    expect(agentKeyScope(AGENT_KEY)).toEqual({ root: null });
  });
});
