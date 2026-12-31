import {
  ACK,
  DATA,
  frame,
  fromBase64Url,
  HELLO,
  RelaySession,
  randomBytes,
} from "@rigcode/contracts/relay";

/**
 * A WebSocket look-alike for the phone's direct connection to its computer on the Wi‑Fi
 * (`ws://<computer>:<port>/lan`, apps/server/src/lan-host.ts). It runs the relay's end-to-end
 * handshake straight over the socket, keyed by the pairing secret, so nothing on the network can
 * read or change what's said, and no secret ever crosses it. It opens (`onopen`) only once the
 * computer's first message decrypts, which proves it holds the secret too: something else on the
 * Wi‑Fi answering at that address never gets a single command.
 *
 * Fails like a WebSocket that couldn't connect: `onerror`, then `onclose`.
 */
export class LanSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private handler: ((e: { data: string }) => void) | null = null;
  /** The computer's first message arrives with "open", before anyone has set onmessage. */
  private early: string[] = [];

  get onmessage() {
    return this.handler;
  }

  set onmessage(fn: ((e: { data: string }) => void) | null) {
    this.handler = fn;
    if (fn && this.early.length) {
      const early = this.early.splice(0);
      queueMicrotask(() => {
        for (const data of early) this.handler?.({ data });
      });
    }
  }

  private ws: WebSocket;
  private session: RelaySession | null = null;
  private nonce = randomBytes(32);
  private chain: Promise<void> = Promise.resolve();

  constructor(
    host: string,
    port: number,
    private secret: string,
  ) {
    // IPv6 literals need brackets in a URL.
    const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    this.ws = new WebSocket(`ws://${h}:${port}/lan`);
    this.ws.binaryType = "arraybuffer";
    this.ws.onopen = () => this.ws.send(frame(HELLO, this.nonce));
    this.ws.onmessage = (e) => {
      if (typeof e.data === "string") return this.fail();
      const buf = new Uint8Array(e.data as ArrayBuffer);
      // In order: each frame's counter follows the last.
      this.chain = this.chain.then(() => this.data(buf));
    };
    this.ws.onclose = () => this.fail();
    this.ws.onerror = () => {};
  }

  private async data(buf: Uint8Array) {
    if (this.readyState >= 2) return;
    try {
      if (!this.session) {
        if (buf[0] !== ACK || buf.length !== 33) throw new Error("unexpected frame");
        this.session = await RelaySession.create(
          fromBase64Url(this.secret),
          this.nonce,
          buf.slice(1),
          "client",
          "lan",
        );
        // Proves to the computer that this phone holds the key; it attaches us after this.
        this.ws.send(await this.session.seal("hello"));
        return;
      }
      if (buf[0] !== DATA) throw new Error("unexpected frame");
      const text = await this.session.open(buf);
      if (this.readyState >= 2) return;
      if (this.readyState === 0) {
        // The computer's first message decrypted: it's really ours. Only now is this "open".
        this.readyState = 1;
        this.onopen?.();
      }
      if (this.handler && !this.early.length) this.handler({ data: text });
      else this.early.push(text);
    } catch {
      // Didn't decrypt: not our computer, or tampered with. Never use this connection.
      this.fail();
    }
  }

  send(text: string) {
    const session = this.session;
    if (!session || this.readyState !== 1) return;
    void session.seal(text).then((f) => {
      if (this.ws.readyState === WebSocket.OPEN) this.ws.send(f as Uint8Array<ArrayBuffer>);
    });
  }

  /** Closed by the app: no `onerror`, just `onclose`. */
  close() {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    try {
      this.ws.close();
    } catch {}
    this.finish();
  }

  /** The handshake failed or the computer went away before it opened: like a failed connect. */
  private fail() {
    if (this.readyState >= 2) return;
    const connecting = this.readyState === 0;
    this.readyState = 2;
    try {
      this.ws.close();
    } catch {}
    if (connecting) this.onerror?.();
    this.finish();
  }

  private finish() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
}
