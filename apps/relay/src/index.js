/**
 * Rig relay. A Mac connects out to /host/<room> and phones connect to /client/<room>; the relay
 * forwards bytes between them. Everything after the handshake is end-to-end encrypted by the two
 * ends (packages/contracts/src/relay.ts), so this code never sees a readable message.
 *
 * What it does enforce:
 * - Room ids are 22+ random base64url characters (128 bits), made by the Mac.
 * - The first Mac to claim a room sets its host key (only a SHA-256 of it is stored). Later host
 *   connections must present the same key, so nobody else can pose as that Mac. One address can
 *   claim at most NEW_ROOMS_PER_HOUR new rooms an hour.
 * - At most MAX_CLIENTS phones per room. A phone that hasn't finished its handshake (sent its two
 *   first frames) within HANDSHAKE_MS of being told the Mac is ready is let go, and when a room is
 *   full, a phone that hasn't finished it makes way for a new one, so knowing a room id isn't
 *   enough to lock its phones out. A Mac that doesn't authenticate within HANDSHAKE_MS goes too.
 * - Messages over MAX_BYTES end the phone's connection (or the channel, when the Mac sent it),
 *   and each room has a message and byte budget (token buckets, generous for real use: terminal
 *   output and diffs come in bursts) so a room can't be used as a free tunnel.
 * - A room nobody has connected to as its Mac for IDLE_MS is deleted (a storage alarm).
 * - Nothing is logged. Storage holds the host key hash and when the Mac was last there; a rate
 *   limiter holds a count of new rooms per hashed address for an hour.
 * - A Mac that stops pinging (shut down, asleep, lost its network) usually doesn't close its
 *   connection, so it counts as offline once it's been quiet for HOST_QUIET_MS; its phones are
 *   closed and wait for it instead of sending into a dead connection.
 *
 * Host protocol: first text message {"t":"auth","key"}; then binary frames are
 * [channel u32 BE][payload] both ways, and text {"t":"open"|"close","ch"} manages channels.
 * Client protocol: text {"t":"waiting"} until the Mac is online, then {"t":"ready"}; binary
 * frames after that are passed through to the Mac on the client's channel. {"t":"offline"} just
 * before the relay closes the connection because the Mac went away.
 * Either end may send the text "ping" at any time; the relay answers "pong".
 */
import { DurableObject } from "cloudflare:workers";

const MAX_CLIENTS = 8;
/**
 * Biggest message: one 10 MB image or file (contracts MAX_IMAGE_BYTES / MAX_FILE_BYTES, and
 * media.get's MAX_SOCKET_MEDIA_BYTES) is 13.4 MB as base64, plus JSON and encryption overhead.
 */
const MAX_BYTES = 14 * 1024 * 1024;
const ROOM = /^[A-Za-z0-9_-]{22,64}$/;
/** The Mac pings every 15 s; three missed pings and it's gone. */
const HOST_QUIET_MS = 50_000;
const CHECK_MS = 20_000;
/** From "ready" to a phone's HELLO and first DATA frame, or from connecting to a Mac's auth. */
const HANDSHAKE_MS = 10_000;
/** Phone frames that make up the handshake (HELLO, then the first DATA). */
const HANDSHAKE_FRAMES = 2;
/** A room whose Mac hasn't been there for this long is deleted. */
const IDLE_MS = 30 * 24 * 60 * 60_000;
const NEW_ROOMS_PER_HOUR = 20;
/**
 * Per-room budgets, both directions together: a burst allowance that refills at a sustained rate.
 * Real use stays well inside: agents stream a message per output chunk (tens a second each, to
 * every phone), terminals up to ~60 a second, and diffs and images come in bursts of megabytes.
 * A script pushing data around all day doesn't. Going over ends the connection that did it.
 */
const MSG_BURST = 10_000;
const MSG_PER_SEC = 500;
const BYTE_BURST = 64 * 1024 * 1024;
const BYTES_PER_SEC = 4 * 1024 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = /^\/(host|client)\/([^/]+)$/.exec(url.pathname);
    if (url.pathname === "/") return new Response("Rig relay\n");
    if (!m || !ROOM.test(m[2])) return new Response("Not found", { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected a WebSocket", { status: 426 });
    // Connections per address per minute, so one script can't use up the free plan's daily
    // requests for everyone. Phones and Macs reconnect far less often than this.
    const ip = request.headers.get("cf-connecting-ip") ?? "";
    if (env.CONNECT_LIMIT && !(await env.CONNECT_LIMIT.limit({ key: ip })).success)
      return new Response("Too many connections. Try again in a minute.", { status: 429 });
    const room = env.ROOMS.get(env.ROOMS.idFromName(m[2]));
    const headers = new Headers(request.headers);
    // The room only ever sees a hash of the address (for the new-rooms limit).
    headers.delete("cf-connecting-ip");
    headers.delete("x-forwarded-for");
    headers.delete("x-real-ip");
    headers.delete("x-rig-from");
    if (m[1] === "host") headers.set("x-rig-from", await sha256(`rig-relay:${ip}`));
    return room.fetch(new Request(`https://room/${m[1]}`, { headers }));
  },
};

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** New rooms one (hashed) address claimed this hour. Everything goes when the hour is up. */
export class Limiter extends DurableObject {
  async take(limit, periodMs) {
    const now = Date.now();
    let w = (await this.ctx.storage.get("w")) ?? null;
    if (!w || now - w.start >= periodMs) w = { start: now, n: 0 };
    if (w.n >= limit) return false;
    w.n++;
    await this.ctx.storage.put("w", w);
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(w.start + periodMs);
    return true;
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Heartbeats from both ends, answered without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    // In memory: a room that has hibernated has been quiet long enough to be refilled anyway.
    this.budget = { msgs: MSG_BURST, bytes: BYTE_BURST, at: Date.now() };
  }

  async fetch(request) {
    const role = new URL(request.url).pathname.slice(1);
    const { 0: client, 1: server } = new WebSocketPair();
    if (role === "host") {
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({
        role: "host-pending",
        at: Date.now(),
        from: request.headers.get("x-rig-from") ?? "",
      });
      await this.check();
    } else {
      // Before this phone joins: if the Mac went quiet, its old phones are let go first.
      const host = this.host();
      const phones = this.clients();
      if (phones.length >= MAX_CLIENTS) {
        // Full: one that never finished its handshake (the oldest) makes way.
        const idle = phones
          .filter((c) => !c.deserializeAttachment().done)
          .sort((a, b) => a.deserializeAttachment().at - b.deserializeAttachment().at)[0];
        if (!idle) return new Response("Too many phones on this Mac", { status: 429 });
        this.closeClient(idle, 4008, "made way for another phone");
      }
      const ch = this.newChannel();
      const now = Date.now();
      this.ctx.acceptWebSocket(server, ["client"]);
      server.serializeAttachment({ role: "client", ch, at: now, readyAt: host ? now : 0, n: 0 });
      await this.check();
      if (host) {
        host.send(JSON.stringify({ t: "open", ch }));
        server.send(JSON.stringify({ t: "ready" }));
      } else server.send(JSON.stringify({ t: "waiting" }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A channel number no phone here has (kept off storage: phones reconnect often). */
  newChannel() {
    const used = new Set(this.clients().map((c) => c.deserializeAttachment().ch));
    for (;;) {
      const ch = (crypto.getRandomValues(new Uint32Array(1))[0] % 0xfffffff0) + 1;
      if (!used.has(ch)) return ch;
    }
  }

  /** Phones connected right now (not ones being let go). */
  clients() {
    return this.ctx
      .getWebSockets("client")
      .filter((ws) => ws.deserializeAttachment()?.role === "client");
  }

  /** The authenticated Mac, if it's online. */
  host(except) {
    const host =
      this.ctx
        .getWebSockets("host")
        .find((ws) => ws !== except && ws.deserializeAttachment()?.role === "host") ?? null;
    if (host && this.quiet(host)) {
      this.drop(host);
      return null;
    }
    return host;
  }

  /** How long since the Mac was last heard from (its pings are answered without waking us). */
  quiet(host) {
    const pinged = this.ctx.getWebSocketAutoResponseTimestamp(host)?.getTime() ?? 0;
    const since = host.deserializeAttachment()?.since ?? 0;
    return Date.now() - Math.max(pinged, since) > HOST_QUIET_MS;
  }

  /** The Mac stopped answering: let it go and tell its phones, which then wait for it. */
  drop(host) {
    host.serializeAttachment({ role: "gone" });
    try {
      host.close(4004, "Mac stopped answering");
    } catch {}
    this.ctx.waitUntil(this.ctx.storage.put("lastSeen", Date.now()));
    for (const c of this.clients()) {
      // Said first as well: a phone may not see the close until the connection times out.
      try {
        c.send(JSON.stringify({ t: "offline" }));
        c.close(4003, "Mac went offline");
      } catch {}
    }
  }

  /** Lets one phone go, and tells the Mac its channel is closed. */
  closeClient(ws, code, reason) {
    const meta = ws.deserializeAttachment() ?? {};
    ws.serializeAttachment({ ...meta, role: "closed" });
    try {
      ws.close(code, reason);
    } catch {}
    if (meta.role === "client") this.host()?.send(JSON.stringify({ t: "close", ch: meta.ch }));
  }

  /** Whether the room's budget covers one more message of `size` bytes (and takes it). */
  spend(size) {
    const b = this.budget;
    const now = Date.now();
    const secs = (now - b.at) / 1000;
    b.at = now;
    b.msgs = Math.min(MSG_BURST, b.msgs + secs * MSG_PER_SEC);
    b.bytes = Math.min(BYTE_BURST, b.bytes + secs * BYTES_PER_SEC);
    if (b.msgs < 1 || b.bytes < size) return false;
    b.msgs -= 1;
    b.bytes -= size;
    return true;
  }

  /** When this socket has to have finished its handshake, if it hasn't yet. */
  deadline(meta) {
    if (meta?.role === "host-pending") return (meta.at ?? 0) + HANDSHAKE_MS;
    if (meta?.role === "client" && !meta.done && meta.readyAt) return meta.readyAt + HANDSHAKE_MS;
    return 0;
  }

  /** Lets go of sockets that didn't finish their handshake in time. */
  expire() {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment();
      const due = this.deadline(meta);
      if (!due || due > now) continue;
      if (meta.role === "client") this.closeClient(ws, 4008, "handshake timed out");
      else {
        ws.serializeAttachment({ role: "gone" });
        try {
          ws.close(4400, "auth first");
        } catch {}
      }
    }
  }

  /**
   * While anyone is connected: an alarm every CHECK_MS (or sooner, for a handshake that's due)
   * that looks at the Mac. With nobody here, alarm() sets the one that deletes an idle room.
   */
  async check() {
    if (!this.ctx.getWebSockets().length) return;
    let next = Date.now() + CHECK_MS;
    for (const ws of this.ctx.getWebSockets()) {
      const due = this.deadline(ws.deserializeAttachment());
      if (due) next = Math.min(next, due + 50);
    }
    const set = await this.ctx.storage.getAlarm();
    if (!set || set > next) await this.ctx.storage.setAlarm(next);
  }

  async alarm() {
    this.host(); // drops it if it went quiet
    this.expire();
    const live = this.ctx
      .getWebSockets()
      .some((ws) => ["host", "host-pending", "client"].includes(ws.deserializeAttachment()?.role));
    if (live) {
      // (No alarm is set while this one runs, so check() always sets the next.)
      await this.check();
      return;
    }
    // Nobody here. A room no Mac ever claimed has nothing worth keeping.
    if (!(await this.ctx.storage.get("hostKey"))) return this.ctx.storage.deleteAll();
    let seen = await this.ctx.storage.get("lastSeen");
    if (typeof seen !== "number") {
      // Claimed before rooms kept this: start counting now.
      seen = Date.now();
      await this.ctx.storage.put("lastSeen", seen);
    }
    // Its Mac comes back after this and claims it again with the same key, as if new.
    if (Date.now() - seen >= IDLE_MS) return this.ctx.storage.deleteAll();
    await this.ctx.storage.setAlarm(seen + IDLE_MS);
  }

  client(ch) {
    return this.clients().find((ws) => ws.deserializeAttachment().ch === ch);
  }

  async webSocketMessage(ws, message) {
    const meta = ws.deserializeAttachment() ?? {};
    const size = typeof message === "string" ? message.length : message.byteLength;

    if (meta.role === "host-pending") {
      if (size > 4096) return ws.close(4400, "auth first");
      let key = "";
      try {
        const msg = JSON.parse(String(message));
        if (msg.t === "auth" && typeof msg.key === "string" && msg.key.length >= 32) key = msg.key;
      } catch {}
      if (!key) return ws.close(4400, "auth first");
      const hash = await sha256(key);
      let known = await this.ctx.storage.get("hostKey");
      if (known && known !== hash) return ws.close(4403, "wrong host key");
      if (!known) {
        // A new room: only so many per address an hour.
        if (!(await this.mayClaim(meta.from))) {
          ws.serializeAttachment({ role: "gone" });
          return ws.close(4429, "too many new rooms from this address");
        }
        // Another Mac may have claimed it while we asked.
        known = await this.ctx.storage.get("hostKey");
        if (known && known !== hash) return ws.close(4403, "wrong host key");
        if (!known) await this.ctx.storage.put("hostKey", hash);
      }
      if (ws.deserializeAttachment()?.role !== "host-pending") return; // timed out meanwhile
      await this.ctx.storage.put("lastSeen", Date.now());
      // One Mac per room: a new connection from it replaces the old one.
      for (const old of this.ctx.getWebSockets("host"))
        if (old !== ws && old.deserializeAttachment()?.role === "host") {
          old.serializeAttachment({ role: "replaced" });
          old.close(4001, "replaced");
        }
      ws.serializeAttachment({ role: "host", since: Date.now() });
      ws.send(JSON.stringify({ t: "ready" }));
      const now = Date.now();
      for (const c of this.clients()) {
        const cm = c.deserializeAttachment();
        if (!cm.done) c.serializeAttachment({ ...cm, readyAt: now, n: 0 });
        ws.send(JSON.stringify({ t: "open", ch: cm.ch }));
        c.send(JSON.stringify({ t: "ready" }));
      }
      await this.check();
      return;
    }

    if (meta.role === "host") {
      if (typeof message === "string") {
        try {
          const msg = JSON.parse(message);
          const c = msg.t === "close" ? this.client(msg.ch) : null;
          if (c) {
            // The Mac knows: no "close" back for this one.
            c.serializeAttachment({ ...c.deserializeAttachment(), role: "closed" });
            c.close(4002, "closed by Mac");
          }
        } catch {}
        return;
      }
      if (message.byteLength < 5) return;
      const ch = new DataView(message).getUint32(0);
      const to = this.client(ch);
      if (!to) return;
      // Too big, or over the room's budget: that phone's session can't go on (a missing frame
      // breaks its encryption anyway), so it reconnects; the Mac stays.
      if (size > MAX_BYTES) return this.closeClient(to, 4009, "message too big");
      if (!this.spend(size)) return this.closeClient(to, 4008, "too much traffic");
      to.send(message.slice(4));
      return;
    }

    if (meta.role === "client") {
      if (size > MAX_BYTES) return this.closeClient(ws, 4009, "message too big");
      if (!this.spend(size)) return this.closeClient(ws, 4008, "too much traffic");
      if (typeof message === "string") return;
      const host = this.host();
      if (!host) return;
      if (!meta.done && meta.readyAt) {
        const n = (meta.n ?? 0) + 1;
        ws.serializeAttachment({ ...meta, n, done: n >= HANDSHAKE_FRAMES });
      }
      const out = new Uint8Array(message.byteLength + 4);
      new DataView(out.buffer).setUint32(0, meta.ch);
      out.set(new Uint8Array(message), 4);
      host.send(out);
    }
  }

  /** Whether the address `from` (a hash) may claim another new room this hour. */
  async mayClaim(from) {
    const limiter = this.env.LIMITER;
    if (!limiter) return true;
    try {
      const stub = limiter.get(limiter.idFromName(from || "unknown"));
      return await stub.take(NEW_ROOMS_PER_HOUR, 60 * 60_000);
    } catch {
      return true; // the limiter being down mustn't take the relay down with it
    }
  }

  async webSocketClose(ws) {
    const meta = ws.deserializeAttachment() ?? {};
    if (meta.role === "client") this.host()?.send(JSON.stringify({ t: "close", ch: meta.ch }));
    if (meta.role === "host") {
      await this.ctx.storage.put("lastSeen", Date.now());
      if (!this.host(ws)) {
        // The Mac went away: its sessions are gone, so the phones start over.
        for (const c of this.clients()) {
          try {
            c.close(4003, "Mac went offline");
          } catch {}
        }
      }
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
