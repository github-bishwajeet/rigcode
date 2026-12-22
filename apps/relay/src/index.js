/**
 * Rig relay. A Mac connects out to /host/<room> and phones connect to /client/<room>; the relay
 * forwards bytes between them. Everything after the handshake is end-to-end encrypted by the two
 * ends (packages/contracts/src/relay.ts), so this code never sees a readable message.
 *
 * What it does enforce:
 * - Room ids are 22+ random base64url characters (128 bits), made by the Mac.
 * - The first Mac to claim a room sets its host key (only a SHA-256 of it is stored). Later host
 *   connections must present the same key, so nobody else can pose as that Mac.
 * - At most MAX_CLIENTS phones per room, and messages over MAX_BYTES are dropped.
 * - Nothing is logged or stored besides the host key hash.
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
const MAX_BYTES = 16 * 1024 * 1024;
const ROOM = /^[A-Za-z0-9_-]{22,64}$/;
/** The Mac pings every 15 s; three missed pings and it's gone. */
const HOST_QUIET_MS = 50_000;
const CHECK_MS = 20_000;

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
    return room.fetch(new Request(`https://room/${m[1]}`, request));
  },
};

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Heartbeats from both ends, answered without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    const role = new URL(request.url).pathname.slice(1);
    const { 0: client, 1: server } = new WebSocketPair();
    if (role === "host") {
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ role: "host-pending" });
    } else {
      // Before this phone joins: if the Mac went quiet, its old phones are let go first.
      const host = this.host();
      if (this.ctx.getWebSockets("client").length >= MAX_CLIENTS) {
        return new Response("Too many phones on this Mac", { status: 429 });
      }
      const ch = ((await this.ctx.storage.get("nextChannel")) ?? 1) >>> 0;
      await this.ctx.storage.put("nextChannel", (ch % 0xfffffff0) + 1);
      this.ctx.acceptWebSocket(server, ["client"]);
      server.serializeAttachment({ role: "client", ch });
      await this.check();
      if (host) {
        host.send(JSON.stringify({ t: "open", ch }));
        server.send(JSON.stringify({ t: "ready" }));
      } else server.send(JSON.stringify({ t: "waiting" }));
    }
    return new Response(null, { status: 101, webSocket: client });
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
    for (const c of this.ctx.getWebSockets("client")) {
      // Said first as well: a phone may not see the close until the connection times out.
      c.send(JSON.stringify({ t: "offline" }));
      c.close(4003, "Mac went offline");
    }
  }

  /** Looks at the Mac now and then while anyone is connected. */
  async check() {
    if (this.ctx.getWebSockets().length && !(await this.ctx.storage.getAlarm()))
      await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
  }

  async alarm() {
    this.host(); // drops it if it went quiet
    await this.check();
  }

  client(ch) {
    return this.ctx.getWebSockets("client").find((ws) => ws.deserializeAttachment()?.ch === ch);
  }

  async webSocketMessage(ws, message) {
    const meta = ws.deserializeAttachment() ?? {};
    const size = typeof message === "string" ? message.length : message.byteLength;
    if (size > MAX_BYTES) return;

    if (meta.role === "host-pending") {
      let key = "";
      try {
        const msg = JSON.parse(String(message));
        if (msg.t === "auth" && typeof msg.key === "string" && msg.key.length >= 32) key = msg.key;
      } catch {}
      if (!key) return ws.close(4400, "auth first");
      const hash = await sha256(key);
      const known = await this.ctx.storage.get("hostKey");
      if (known && known !== hash) return ws.close(4403, "wrong host key");
      if (!known) await this.ctx.storage.put("hostKey", hash);
      // One Mac per room: a new connection from it replaces the old one.
      for (const old of this.ctx.getWebSockets("host"))
        if (old !== ws && old.deserializeAttachment()?.role === "host") {
          old.serializeAttachment({ role: "replaced" });
          old.close(4001, "replaced");
        }
      ws.serializeAttachment({ role: "host", since: Date.now() });
      ws.send(JSON.stringify({ t: "ready" }));
      await this.check();
      for (const c of this.ctx.getWebSockets("client")) {
        const ch = c.deserializeAttachment()?.ch;
        ws.send(JSON.stringify({ t: "open", ch }));
        c.send(JSON.stringify({ t: "ready" }));
      }
      return;
    }

    if (meta.role === "host") {
      if (typeof message === "string") {
        try {
          const msg = JSON.parse(message);
          if (msg.t === "close") this.client(msg.ch)?.close(4002, "closed by Mac");
        } catch {}
        return;
      }
      if (message.byteLength < 5) return;
      const ch = new DataView(message).getUint32(0);
      this.client(ch)?.send(message.slice(4));
      return;
    }

    if (meta.role === "client") {
      if (typeof message === "string") return;
      const host = this.host();
      if (!host) return;
      const out = new Uint8Array(message.byteLength + 4);
      new DataView(out.buffer).setUint32(0, meta.ch);
      out.set(new Uint8Array(message), 4);
      host.send(out);
    }
  }

  async webSocketClose(ws) {
    const meta = ws.deserializeAttachment() ?? {};
    if (meta.role === "client") this.host()?.send(JSON.stringify({ t: "close", ch: meta.ch }));
    if (meta.role === "host" && !this.host(ws)) {
      // The Mac went away: its sessions are gone, so the phones start over.
      for (const c of this.ctx.getWebSockets("client")) c.close(4003, "Mac went offline");
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
