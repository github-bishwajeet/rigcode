import {
  ACK,
  frame,
  HELLO,
  RelaySession,
  randomBytes,
  toBase64Url,
} from "@rigcode/contracts/relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayHost } from "../src/relay-host.js";

/** Stands in for the global WebSocket: send() throws unless open, like Node's. */
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  binaryType = "";
  sent: (string | Uint8Array)[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string | Uint8Array) {
    if (this.readyState !== FakeSocket.OPEN) throw new Error("InvalidStateError");
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  binary(ch: number, payload: Uint8Array) {
    const out = new Uint8Array(payload.length + 4);
    new DataView(out.buffer).setUint32(0, ch);
    out.set(payload, 4);
    this.onmessage?.({ data: out.buffer });
  }
}

const tick = () => new Promise((r) => setTimeout(r, 20));

afterEach(() => {
  vi.unstubAllGlobals();
  FakeSocket.all = [];
});

describe("RelayHost", () => {
  it("drops a reply that finishes while the relay is reconnecting, without throwing", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const secret = randomBytes(32);
    let finish: () => void = () => {};
    let peer: { send(data: string): void } | null = null;
    const host = new RelayHost(
      { room: "room", hostKey: "key", secret: toBase64Url(secret) },
      (p) => {
        peer = p;
        return {
          // A slow command (git push from the phone): answers after the reconnect.
          message: () =>
            new Promise<void>((resolve) => {
              finish = () => {
                p.send("reply");
                resolve();
              };
            }),
          close() {},
        };
      },
      () => {},
      "ws://fake",
    );
    const errors: unknown[] = [];
    const onErr = (e: unknown) => errors.push(e);
    process.on("unhandledRejection", onErr);
    try {
      host.start();
      const ws1 = FakeSocket.all[0] as FakeSocket;
      ws1.open();
      ws1.onmessage?.({ data: JSON.stringify({ t: "ready" }) });
      ws1.onmessage?.({ data: JSON.stringify({ t: "open", ch: 1 }) });

      // Phone handshake: hello with its nonce, the Mac answers with its own.
      const clientNonce = randomBytes(32);
      ws1.binary(1, frame(HELLO, clientNonce));
      await tick();
      const ack = ws1.sent.find((d) => d instanceof Uint8Array) as Uint8Array;
      expect(ack[4]).toBe(ACK);
      const phone = await RelaySession.create(secret, clientNonce, ack.slice(5), "client");
      ws1.binary(1, await phone.seal("hello"));
      await tick();
      expect(peer).not.toBeNull();
      ws1.binary(1, await phone.seal(JSON.stringify({ id: "1", command: { type: "ping" } })));
      await tick();

      // The heartbeat gives up on the socket; the new one is still connecting.
      (host as unknown as { reconnectNow(ws: FakeSocket): void }).reconnectNow(ws1);
      const ws2 = FakeSocket.all[1] as FakeSocket;
      expect(ws2.readyState).toBe(FakeSocket.CONNECTING);
      finish();
      await tick();
      expect(errors).toEqual([]);
      expect(ws2.sent).toEqual([]);

      // Once the new socket is open, the stale channel's reply still isn't sent on it.
      ws2.open();
      (peer as unknown as { send(d: string): void }).send("late");
      await tick();
      expect(ws2.sent.filter((d) => d instanceof Uint8Array)).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      process.off("unhandledRejection", onErr);
      host.stop();
    }
  });
});
