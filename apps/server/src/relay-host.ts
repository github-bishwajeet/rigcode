/**
 * The Mac's side of the Rig relay (apps/relay). When turned on in Settings, Rig keeps one
 * outbound WebSocket to the relay. Each phone that connects through it gets a channel; the
 * phone and this Mac agree on fresh keys (packages/contracts/src/relay.ts) and only then is the
 * phone attached like any other client. Frames that don't decrypt end that channel.
 */
import {
  ACK,
  DATA,
  frame,
  fromBase64Url,
  HELLO,
  RELAY_URL,
  RelaySession,
  randomBytes,
} from "@rigcode/contracts/relay";
import { setRemoteAwake } from "./keep-awake.js";
import { loadPairing } from "./pairing.js";

type Attach = (peer: { send(data: string): void; close?(): void }) => {
  message(data: string): Promise<void>;
  close(): void;
};

type Channel = {
  session: RelaySession | null;
  client: ReturnType<Attach> | null;
  hostNonce: Uint8Array;
  clientNonce: Uint8Array | null;
};

let current: RelayHost | null = null;
const HEARTBEAT_MS = 15_000;

/** Whether this Mac is online at the relay right now (for Settings). */
export function relayConnected(): boolean {
  return current?.connected ?? false;
}

export class RelayHost {
  connected = false;
  private ws: WebSocket | null = null;
  private channels = new Map<number, Channel>();
  private retryMs = 2_000;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  /** When the relay last sent anything; a quiet socket after a sleep is a dead one. */
  private lastHeard = 0;

  get room() {
    return this.cfg.room;
  }

  constructor(
    private cfg: { room: string; hostKey: string; secret: string },
    private attach: Attach,
    private log: (m: string) => void = (m) => console.log(`[rig:relay] ${m}`),
    private url = RELAY_URL,
  ) {}

  start() {
    current?.stop();
    current = this;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    this.ws?.close();
    this.closeChannels();
    if (current === this) current = null;
  }

  private closeChannels() {
    for (const ch of this.channels.values()) ch.client?.close();
    this.channels.clear();
  }

  private connect() {
    if (this.stopped) return;
    const ws = new WebSocket(`${this.url}/host/${this.cfg.room}`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ t: "auth", key: this.cfg.hostKey }));
      this.startHeartbeat(ws);
    };
    ws.onmessage = (e) => {
      this.lastHeard = Date.now();
      if (typeof e.data === "string") this.control(e.data);
      else void this.data(new Uint8Array(e.data as ArrayBuffer));
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      clearInterval(this.heartbeat);
      this.ws = null;
      if (this.connected) this.log(`disconnected (${e.code})`);
      this.connected = false;
      this.closeChannels();
      if (e.code === 4403) {
        this.log("the relay rejected this Mac's key; turn the relay off and on to get new keys");
        return;
      }
      this.timer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 60_000);
    };
    ws.onerror = () => {};
  }

  /**
   * The relay answers "ping" with "pong" on its own. After the Mac sleeps or changes network the
   * socket can look open while the relay has long dropped it, and phones then can't reach this
   * Mac. No answer, or a timer that fired far too late (the Mac was asleep), means reconnect now.
   */
  private startHeartbeat(ws: WebSocket) {
    clearInterval(this.heartbeat);
    this.lastHeard = Date.now();
    let lastTick = Date.now();
    this.heartbeat = setInterval(() => {
      const now = Date.now();
      const slept = now - lastTick > HEARTBEAT_MS * 3;
      lastTick = now;
      if (this.ws !== ws) return clearInterval(this.heartbeat);
      if (slept || now - this.lastHeard > HEARTBEAT_MS * 3) {
        this.log(slept ? "reconnecting after sleep" : "no answer from the relay, reconnecting");
        return this.reconnectNow(ws);
      }
      if (ws.readyState === WebSocket.OPEN) ws.send("ping");
    }, HEARTBEAT_MS);
  }

  private reconnectNow(ws: WebSocket) {
    clearInterval(this.heartbeat);
    ws.onclose = null;
    ws.onmessage = null;
    try {
      ws.close();
    } catch {}
    this.ws = null;
    this.connected = false;
    this.closeChannels();
    this.retryMs = 2_000;
    clearTimeout(this.timer);
    this.connect();
  }

  private control(text: string) {
    if (text === "pong") return;
    let msg: { t?: string; ch?: number };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.t === "ready") {
      this.connected = true;
      this.retryMs = 2_000;
      this.log("online");
    } else if (msg.t === "open" && typeof msg.ch === "number") {
      this.channels.get(msg.ch)?.client?.close();
      this.channels.set(msg.ch, {
        session: null,
        client: null,
        hostNonce: randomBytes(32),
        clientNonce: null,
      });
    } else if (msg.t === "close" && typeof msg.ch === "number") {
      this.channels.get(msg.ch)?.client?.close();
      this.channels.delete(msg.ch);
    }
  }

  /**
   * Sends on the current socket, only while it's open. With `c`, only while that channel is
   * still the live one: a reply that finishes after a reconnect belongs to a phone that's gone
   * (and sending on a socket that is still connecting throws).
   */
  private send(ch: number, payload: Uint8Array, c?: Channel) {
    if (c && this.channels.get(ch) !== c) return;
    const out = new Uint8Array(payload.length + 4);
    new DataView(out.buffer).setUint32(0, ch);
    out.set(payload, 4);
    this.sendRaw(out);
  }

  private sendRaw(data: string | Uint8Array) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(data);
    } catch {
      // Closed under us: the reconnect takes over.
    }
  }

  private drop(ch: number) {
    this.channels.get(ch)?.client?.close();
    this.channels.delete(ch);
    this.sendRaw(JSON.stringify({ t: "close", ch }));
  }

  private async data(buf: Uint8Array) {
    if (buf.length < 5) return;
    const ch = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0);
    const payload = buf.subarray(4);
    const c = this.channels.get(ch);
    if (!c) return;
    try {
      if (payload[0] === HELLO && !c.clientNonce) {
        c.clientNonce = payload.slice(1);
        c.session = await RelaySession.create(
          fromBase64Url(this.cfg.secret),
          c.clientNonce,
          c.hostNonce,
          "host",
        );
        this.send(ch, frame(ACK, c.hostNonce), c);
        return;
      }
      if (payload[0] !== DATA || !c.session) throw new Error("unexpected frame");
      const text = await c.session.open(payload);
      if (this.channels.get(ch) !== c) return;
      if (!c.client) {
        // The first frame decrypted, so the phone has the secret: it's one of ours.
        const session = c.session;
        c.client = this.attach({
          send: (data) =>
            void session
              .seal(data)
              .then((f) => this.send(ch, f, c))
              .catch(() => {}),
          // Rig drops it ("New code", signing out): end the channel at the relay too.
          close: () => {
            if (this.channels.get(ch) === c) this.drop(ch);
          },
        });
        return; // the first frame is only the phone's hello
      }
      await c.client.message(text);
    } catch {
      // Wrong key, tampering or a protocol error: this phone has to start over.
      this.drop(ch);
    }
  }
}

let attachFn: Attach | null = null;

/** Called once at startup with how to attach a client; starts the relay if it's turned on. */
export function installRelay(attach: Attach) {
  attachFn = attach;
  applyRelay();
}

/** Starts, restarts or stops the relay connection to match pairing.json. */
export function applyRelay() {
  const { enabled, relay } = loadPairing();
  const want = enabled && relay?.enabled && process.env.RIG_RELAY !== "off" ? relay : null;
  setRemoteAwake(Boolean(want && (want.keepAwake ?? true)));
  if (!want || !attachFn) {
    current?.stop();
    return;
  }
  if (current && current.room === want.room) return;
  new RelayHost(want, attachFn, undefined, process.env.RIG_RELAY_URL || RELAY_URL).start();
}
