/**
 * The relay (src/index.js) in Miniflare (workerd), driven over WebSockets at the frame level.
 * Takes about two minutes (handshake deadlines are real time). Miniflare isn't a dependency of
 * the repo; from apps/relay:
 *   npm i --no-save miniflare@4 && node test/relay.test.mjs
 * IDLE_MS is patched to 3 s so the idle-room deletion can be seen.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
assert.match(source, /^const IDLE_MS = .*;$/m);
const mf = new Miniflare({
  modules: true,
  script: source.replace(/^const IDLE_MS = .*;$/m, "const IDLE_MS = 3000;"),
  compatibilityDate: "2025-06-01",
  durableObjects: {
    ROOMS: { className: "Room", useSQLite: true },
    LIMITER: { className: "Limiter", useSQLite: true },
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let roomN = 0;
const newRoom = () => `room${String(++roomN).padStart(4, "0")}AAAAAAAAAAAAAAAAAAAA`;

async function open(path, ip = "1.2.3.4") {
  const res = await mf.dispatchFetch(`http://relay${path}`, {
    headers: { Upgrade: "websocket", "cf-connecting-ip": ip },
  });
  if (res.status !== 101) return { status: res.status };
  const ws = res.webSocket;
  ws.accept();
  // Miniflare's socket proxy only passes a close to a socket that has sent something.
  ws.send("ping");
  const s = { ws, texts: [], bins: [], closed: null, status: 101 };
  ws.addEventListener("message", (e) => {
    if (typeof e.data === "string") s.texts.push(e.data);
    else s.bins.push(new Uint8Array(e.data));
  });
  ws.addEventListener("close", (e) => {
    s.closed = e.code;
  });
  return s;
}
async function until(fn, ms = 3000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const KEY = "k".repeat(40);
async function host(room, key = KEY, ip) {
  const h = await open(`/host/${room}`, ip);
  h.ws.send(JSON.stringify({ t: "auth", key }));
  return h;
}
const opens = (h) =>
  h.texts
    .filter((t) => t !== "pong")
    .map((t) => JSON.parse(t))
    .filter((m) => m.t === "open");
const closes = (h) =>
  h.texts.map((t) => (t === "pong" ? {} : JSON.parse(t))).filter((m) => m.t === "close");

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`ok   ${name}`);
  } catch (e) {
    results.push(`FAIL ${name}: ${e.message}`);
  }
}

await test("forwarding both ways, ping/pong", async () => {
  const room = newRoom();
  const h = await host(room);
  await until(() => h.texts.includes('{"t":"ready"}'), 3000, "host ready");
  const c = await open(`/client/${room}`);
  await until(() => c.texts.includes('{"t":"ready"}'), 3000, "client ready");
  await until(() => opens(h).length === 1, 3000, "open");
  const ch = opens(h)[0].ch;
  c.ws.send(new Uint8Array([1, 9, 9]));
  await until(() => h.bins.length === 1);
  assert.equal(new DataView(h.bins[0].buffer).getUint32(0), ch);
  assert.deepEqual([...h.bins[0].slice(4)], [1, 9, 9]);
  const out = new Uint8Array(7);
  new DataView(out.buffer).setUint32(0, ch);
  out.set([2, 7, 7], 4);
  h.ws.send(out);
  await until(() => c.bins.length === 1);
  assert.deepEqual([...c.bins[0]], [2, 7, 7]);
  c.ws.send("ping");
  await until(() => c.texts.includes("pong"));
  // Handshake finished (2 frames): it stays past the deadline.
  c.ws.send(new Uint8Array([3, 1]));
  await sleep(11_500);
  assert.equal(c.closed, null, "a phone that finished its handshake stays");
  h.ws.send("ping"); // keeps the host from counting as quiet in later checks
});

await test("wrong host key is refused", async () => {
  const room = newRoom();
  const h = await host(room);
  await until(() => h.texts.includes('{"t":"ready"}'));
  const bad = await host(room, "x".repeat(40));
  await until(() => bad.closed !== null);
  assert.equal(bad.closed, 4403);
});

await test("silent phone is let go after the handshake deadline; Mac told", async () => {
  const room = newRoom();
  const h = await host(room);
  await until(() => h.texts.includes('{"t":"ready"}'));
  const c = await open(`/client/${room}`);
  await until(() => opens(h).length === 1);
  c.ws.send(new Uint8Array([1, 0])); // HELLO only
  await until(() => c.closed !== null, 14_000, "handshake timeout close");
  assert.equal(c.closed, 4008);
  await until(() => closes(h).some((m) => m.ch === opens(h)[0].ch), 2000, "close to host");
});

await test("waiting phones don't time out; a full room makes way for a new phone", async () => {
  const room = newRoom();
  const waiting = [];
  for (let i = 0; i < 8; i++) {
    const c = await open(`/client/${room}`);
    await until(() => c.texts.includes('{"t":"waiting"}'));
    waiting.push(c);
  }
  const ninth = await open(`/client/${room}`);
  assert.equal(ninth.status, 101);
  await until(() => waiting[0].closed !== null, 3000, "oldest evicted");
  assert.equal(waiting[0].closed, 4008);
  assert.ok(waiting.slice(1).every((c) => c.closed === null));
  await sleep(11_000);
  assert.ok(
    waiting.slice(1).every((c) => c.closed === null),
    "waiting phones have no deadline",
  );
  for (const c of [...waiting, ninth]) c.ws.close();
});

await test("full room of finished phones refuses a ninth", async () => {
  const room = newRoom();
  const h = await host(room);
  await until(() => h.texts.includes('{"t":"ready"}'));
  const cs = [];
  for (let i = 0; i < 8; i++) {
    const c = await open(`/client/${room}`);
    await until(() => c.texts.includes('{"t":"ready"}'));
    c.ws.send(new Uint8Array([1]));
    c.ws.send(new Uint8Array([3]));
    cs.push(c);
  }
  await until(() => h.bins.length === 16);
  const ninth = await open(`/client/${room}`);
  assert.equal(ninth.status, 429);
});

await test("oversized phone message ends that phone", async () => {
  const room = newRoom();
  const h = await host(room);
  await until(() => h.texts.includes('{"t":"ready"}'));
  const c = await open(`/client/${room}`);
  await until(() => c.texts.includes('{"t":"ready"}'));
  c.ws.send(new Uint8Array(14 * 1024 * 1024 + 1));
  await until(() => c.closed !== null, 5000);
  assert.equal(c.closed, 4009);
  assert.equal(h.bins.length, 0);
});

await test("a 10 MB image (as base64 + overhead) still goes through", async () => {
  const room = newRoom();
  const h = await host(room);
  await until(() => h.texts.includes('{"t":"ready"}'));
  const c = await open(`/client/${room}`);
  await until(() => opens(h).length === 1);
  const ch = opens(h)[0].ch;
  const size = Math.ceil((10 * 1024 * 1024 * 4) / 3) + 2000;
  const out = new Uint8Array(size + 4);
  new DataView(out.buffer).setUint32(0, ch);
  h.ws.send(out);
  await until(() => c.bins.length === 1, 5000);
  assert.equal(c.bins[0].length, size);
  assert.equal(c.closed, null);
});

await test("byte budget: sustained flood closes the phone", async () => {
  const room = newRoom();
  const h = await host(room);
  await until(() => h.texts.includes('{"t":"ready"}'));
  const c = await open(`/client/${room}`);
  await until(() => c.texts.includes('{"t":"ready"}'));
  for (let i = 0; i < 8 && c.closed === null; i++) c.ws.send(new Uint8Array(12 * 1024 * 1024));
  await until(() => c.closed !== null, 8000, "budget close");
  assert.equal(c.closed, 4008);
  assert.ok(h.bins.length >= 4 && h.bins.length < 8, `forwarded ${h.bins.length}`);
});

await test("message budget: a flood of small messages closes the phone", async () => {
  const room = newRoom();
  const h = await host(room);
  await until(() => h.texts.includes('{"t":"ready"}'));
  const c = await open(`/client/${room}`);
  await until(() => c.texts.includes('{"t":"ready"}'));
  for (let i = 0; i < 14_000 && c.closed === null; i++) c.ws.send(new Uint8Array([3, 0, 0, 0, 0]));
  await until(() => c.closed !== null, 10_000, "msg budget close");
  assert.equal(c.closed, 4008);
});

await test("new rooms per address per hour", async () => {
  const hs = [];
  for (let i = 0; i < 21; i++) {
    hs.push(await host(newRoom(), KEY, "9.9.9.9"));
  }
  await until(() => hs.every((h) => h.texts.includes('{"t":"ready"}') || h.closed !== null), 8000);
  const refused = hs.filter((h) => h.closed === 4429).length;
  assert.equal(refused, 1, `refused ${refused}`);
  // Another address isn't affected, and a room already claimed can be reconnected.
  const other = await host(newRoom(), KEY, "8.8.8.8");
  await until(() => other.texts.includes('{"t":"ready"}'));
});

await test("host that never authenticates is let go", async () => {
  const h = await open(`/host/${newRoom()}`);
  await until(() => h.closed !== null, 14_000, "auth timeout");
  assert.equal(h.closed, 4400);
});

await test("phone waiting for the Mac gets its handshake window when the Mac comes", async () => {
  const room = newRoom();
  const c = await open(`/client/${room}`);
  await until(() => c.texts.includes('{"t":"waiting"}'));
  await sleep(11_000);
  const h = await host(room);
  await until(() => c.texts.includes('{"t":"ready"}'));
  await until(() => opens(h).length === 1);
  c.ws.send(new Uint8Array([1]));
  await sleep(500);
  c.ws.send(new Uint8Array([3]));
  await sleep(11_000);
  assert.equal(c.closed, null);
  assert.equal(h.bins.length, 2);
});

await test("an idle room is deleted (IDLE_MS patched short)", async () => {
  const room = newRoom();
  const h = await host(room);
  await until(() => h.texts.includes('{"t":"ready"}'));
  h.ws.close();
  await sleep(30_000);
  const other = await host(room, "z".repeat(40));
  await until(() => other.texts.includes('{"t":"ready"}') || other.closed !== null, 5000);
  assert.equal(other.closed, null, "room was deleted, so a new key can claim it");
});

console.log(results.join("\n"));
await mf.dispose();
process.exit(results.some((r) => r.startsWith("FAIL")) ? 1 : 0);
