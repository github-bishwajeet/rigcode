import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpApp } from "../src/http.js";
import { LOCAL_KEY } from "../src/local-key.js";
import { Orchestrator } from "../src/orchestrator.js";
import { fakeProvider } from "../src/providers/fake.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { Store } from "../src/store.js";

const closers: (() => void)[] = [];
afterEach(() => {
  for (const f of closers.splice(0)) f();
});

async function start() {
  const store = new Store(join(mkdtempSync(join(tmpdir(), "rig-http-")), "t.db"));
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
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?key=${LOCAL_KEY}`);
  const messages: Record<string, unknown>[] = [];
  ws.onmessage = (m) => messages.push(JSON.parse(String(m.data)));
  await new Promise((r) => (ws.onopen = r));
  closers.push(() => ws.close());
  const ack = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const a = messages.find((m) => m.type === "ack" && m.id === id);
      if (a) return a;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no ack for ${id}`);
  };
  return { ws, ack, messages, port };
}

describe("WebSocket protocol", () => {
  it("answers invalid commands with the request's id and a readable error", async () => {
    const c = await start();
    c.ws.send(
      JSON.stringify({
        id: "r1",
        command: { type: "git.commit", projectId: "p", message: "", paths: [] },
      }),
    );
    expect(await c.ack("r1")).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Invalid command \(command\.message\)/),
    });
    c.ws.send(JSON.stringify({ id: "r2", command: { type: "no.such.thing" } }));
    expect(await c.ack("r2")).toMatchObject({ ok: false });
    c.ws.send("not json");
    expect(await c.ack("unknown")).toMatchObject({ ok: false });
  });

  it("sends a snapshot with providers, and acks valid commands", async () => {
    const c = await start();
    await new Promise((r) => setTimeout(r, 50));
    expect(c.messages[0]).toMatchObject({ type: "snapshot", projects: [], threads: [] });
    c.ws.send(JSON.stringify({ id: "a", command: { type: "providers.list" } }));
    expect(await c.ack("a")).toMatchObject({ ok: true });
  });

  it("rejects WebSocket connections from other websites", async () => {
    const c = await start();
    const res = await fetch(`http://127.0.0.1:${c.port}/ws?key=${LOCAL_KEY}`, {
      headers: { origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
  });
});
