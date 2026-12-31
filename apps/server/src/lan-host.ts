/**
 * The computer's side of a direct phone connection on the Wi‑Fi (`ws://<computer>:<port>/lan`).
 * It runs the relay's end-to-end handshake (packages/contracts/src/relay.ts) straight over the
 * socket, keyed by the computer's LAN secret (or its relay secret, which phones paired before 1.5
 * have), so nothing on the network can read the session, and neither side trusts the other until
 * the other has proven it holds the secret:
 *
 *   phone → HELLO (nonce)      computer → ACK (nonce)
 *   phone → DATA "hello"       (decrypts: the phone is paired; only now is it attached)
 *   computer → DATA snapshot   (decrypts: the computer is the real one; only now is it "open")
 *
 * Before the phone's first DATA frame decrypts, the computer sends nothing but its nonce.
 */
import {
  ACK,
  DATA,
  frame,
  fromBase64Url,
  HELLO,
  RelaySession,
  randomBytes,
} from "@rigcode/contracts/relay";

type Attached = { message(data: string): Promise<void>; close(): void };

export type LanPeer = {
  /** Sends a binary frame on the socket. */
  send(data: Uint8Array): void;
  /** Closes the socket. */
  close(): void;
};

/** How long a phone has to prove it's paired before the socket is closed. */
const HANDSHAKE_MS = 10_000;

export class LanConnection {
  private hostNonce = randomBytes(32);
  private candidates: RelaySession[] | null = null;
  private session: RelaySession | null = null;
  private client: Attached | null = null;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private timer: ReturnType<typeof setTimeout>;

  constructor(
    private peer: LanPeer,
    /** The secrets a phone may hold (read on each connection: "New code" changes them). */
    private secrets: string[],
    /** Attaches the phone like any other client once it has proven it's paired. */
    private attach: (send: (data: string) => void) => Attached,
    /** A wrong key or a broken handshake (counted towards the address's lockout). */
    private onFailure: () => void,
  ) {
    this.timer = setTimeout(() => this.fail(), HANDSHAKE_MS);
  }

  /** A frame from the phone. Frames are handled one at a time, in order. */
  receive(data: Uint8Array | string) {
    this.chain = this.chain.then(() => this.handle(data)).catch(() => this.fail());
  }

  /** The socket closed. */
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.client?.close();
    this.client = null;
  }

  private fail() {
    if (this.closed) return;
    if (!this.client) this.onFailure();
    this.close();
    this.peer.close();
  }

  private async handle(data: Uint8Array | string) {
    if (this.closed) return;
    if (typeof data === "string") throw new Error("text frame");
    if (!this.candidates) {
      if (data[0] !== HELLO || data.length !== 33) throw new Error("expected hello");
      const clientNonce = data.slice(1);
      if (!this.secrets.length) throw new Error("no LAN secret");
      this.candidates = await Promise.all(
        this.secrets.map((s) =>
          RelaySession.create(fromBase64Url(s), clientNonce, this.hostNonce, "host", "lan"),
        ),
      );
      this.peer.send(frame(ACK, this.hostNonce));
      return;
    }
    if (data[0] !== DATA) throw new Error("expected data");
    if (!this.session) {
      // The phone's first frame: whichever secret it decrypts with is the one it holds.
      for (const candidate of this.candidates) {
        try {
          await candidate.open(data);
          this.session = candidate;
          break;
        } catch {}
      }
      if (!this.session) throw new Error("wrong key");
      clearTimeout(this.timer);
      const session = this.session;
      this.client = this.attach((text) => {
        void session
          .seal(text)
          .then((f) => {
            if (!this.closed) this.peer.send(f);
          })
          .catch(() => {});
      });
      return; // the first frame is only the phone's hello
    }
    const text = await this.session.open(data);
    // Decrypted in order; commands run side by side, as on any other connection.
    void this.client?.message(text);
  }
}
