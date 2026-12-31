/**
 * End-to-end encryption between the phone and the Mac through the Rig relay.
 *
 * The relay only forwards bytes. The phone learns the Mac's relay secret once, over the paired
 * connection at home, and from then on every message is AES-256-GCM encrypted with keys derived
 * from that secret and two fresh nonces per session (one from each side). So the relay can't read
 * or forge anything, and replaying a recorded session fails: the Mac's nonce is new each time.
 * Within a session each direction numbers its frames, and anything out of order is rejected.
 *
 * Frames (binary, first byte is the type):
 *   1 HELLO  client → host  nonce (32 bytes)
 *   2 ACK    host → client  nonce (32 bytes)
 *   3 DATA   either way     counter (8 bytes, big endian) + ciphertext
 * The host attaches a session only after the client's first DATA frame decrypts, which proves
 * the client holds the secret; the client treats the connection as open only after the host's
 * first DATA frame decrypts, which proves the host does.
 *
 * The same handshake runs directly over the LAN (`ws://<computer>:<port>/lan`, no channel
 * prefix), keyed by the computer's LAN secret from the pairing code (or its relay secret, for
 * phones paired before LAN secrets existed), with the "lan" key label. The pairing token and
 * account JWTs are never sent over the LAN.
 */
export const RELAY_URL = "wss://relay.jeetstack.com";
export const HELLO = 1;
export const ACK = 2;
export const DATA = 3;

const subtle = () => globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function randomBytes(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

export function toBase64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function frame(type: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(body.length + 1);
  out[0] = type;
  out.set(body, 1);
  return out;
}

async function deriveKey(secret: Uint8Array, salt: Uint8Array, info: string): Promise<CryptoKey> {
  const ikm = await subtle().importKey("raw", secret as BufferSource, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: enc.encode(info) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function iv(counter: bigint): Uint8Array {
  const out = new Uint8Array(12);
  new DataView(out.buffer).setBigUint64(4, counter);
  return out;
}

/** One encrypted session. Throws on anything that doesn't decrypt or arrives out of order. */
export class RelaySession {
  private sent = 0n;
  private received = 0n;
  // Encrypt/decrypt are async; chaining keeps frames in order whatever order the calls finish in.
  private sealing: Promise<unknown> = Promise.resolve();
  private opening: Promise<unknown> = Promise.resolve();

  private constructor(
    private sendKey: CryptoKey,
    private receiveKey: CryptoKey,
  ) {}

  static async create(
    secret: Uint8Array,
    clientNonce: Uint8Array,
    hostNonce: Uint8Array,
    role: "client" | "host",
    /**
     * Which transport the keys are for. The same secret never yields the same keys on the relay
     * and on a direct LAN connection, so frames from one can't be replayed on the other.
     */
    label: "relay" | "lan" = "relay",
  ): Promise<RelaySession> {
    if (secret.length < 32 || clientNonce.length !== 32 || hostNonce.length !== 32)
      throw new Error("bad relay key material");
    const salt = new Uint8Array(64);
    salt.set(clientNonce, 0);
    salt.set(hostNonce, 32);
    const [c2h, h2c] = await Promise.all([
      deriveKey(secret, salt, `rig ${label} v1 client to host`),
      deriveKey(secret, salt, `rig ${label} v1 host to client`),
    ]);
    return role === "client" ? new RelaySession(c2h, h2c) : new RelaySession(h2c, c2h);
  }

  /** A DATA frame carrying `text`. Frames come out in call order. */
  seal(text: string): Promise<Uint8Array> {
    const next = this.sealing.then(() => this.sealNow(text));
    this.sealing = next.catch(() => {});
    return next;
  }

  /** The text in a DATA frame. Call in the order frames arrived. */
  open(data: Uint8Array): Promise<string> {
    const next = this.opening.then(() => this.openNow(data));
    this.opening = next.catch(() => {});
    return next;
  }

  private async sealNow(text: string): Promise<Uint8Array> {
    const counter = ++this.sent;
    const ct = new Uint8Array(
      await subtle().encrypt(
        {
          name: "AES-GCM",
          iv: iv(counter) as BufferSource,
          additionalData: new Uint8Array([DATA]),
        },
        this.sendKey,
        enc.encode(text),
      ),
    );
    const out = new Uint8Array(1 + 8 + ct.length);
    out[0] = DATA;
    new DataView(out.buffer).setBigUint64(1, counter);
    out.set(ct, 9);
    return out;
  }

  private async openNow(data: Uint8Array): Promise<string> {
    if (data.length < 9 + 16 || data[0] !== DATA) throw new Error("not a data frame");
    const counter = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(1);
    if (counter !== this.received + 1n) throw new Error("relay frame out of order");
    const pt = await subtle().decrypt(
      { name: "AES-GCM", iv: iv(counter) as BufferSource, additionalData: new Uint8Array([DATA]) },
      this.receiveKey,
      data.subarray(9) as BufferSource,
    );
    this.received = counter;
    return dec.decode(pt);
  }
}
