import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { dataDir } from "./config.js";
import { relayConnected } from "./relay-host.js";

export type PairingFile = {
  /** When true, the server listens on the LAN and accepts token-authenticated clients. */
  enabled: boolean;
  /** Shared secret phones must present on `/ws?token=…`. */
  token: string;
  /** Reaching this Mac through the Rig relay when the phone isn't on the same Wi‑Fi. */
  relay?: RelayConfig;
};

export type RelayConfig = {
  enabled: boolean;
  /** Relay room id (random, 128 bits). */
  room: string;
  /** Proves to the relay that this Mac owns the room. Never leaves this Mac. */
  hostKey: string;
  /** Encrypts every message with the phone. Shared with paired phones only. */
  secret: string;
  /** Keep this Mac from sleeping while plugged in, so phones can reach it. Default on. */
  keepAwake?: boolean;
};

export function newRelayConfig(enabled: boolean): RelayConfig {
  return {
    enabled,
    room: randomBytes(16).toString("base64url"),
    hostKey: randomBytes(32).toString("base64url"),
    secret: randomBytes(32).toString("base64url"),
  };
}

export type PairingStatus = {
  enabled: boolean;
  /** Present for local (loopback) callers only. */
  token?: string;
  port: number;
  /** Addresses the phone can try: LAN IPv4 first, then Tailscale. */
  hosts: string[];
  /** Deep link / QR payload the mobile app scans. */
  pairUrl?: string;
  bind: "loopback" | "lan";
  relay?: {
    enabled: boolean;
    connected: boolean;
    keepAwake: boolean;
    room?: string;
    secret?: string;
  };
};

const pairingPath = () => join(dataDir(), "pairing.json");

function newToken() {
  // Short enough to type, long enough to be impractical to guess on a LAN.
  return randomBytes(9).toString("base64url");
}

export function loadPairing(): PairingFile {
  try {
    const raw = JSON.parse(readFileSync(pairingPath(), "utf8")) as Partial<PairingFile>;
    if (
      typeof raw.enabled === "boolean" &&
      typeof raw.token === "string" &&
      raw.token.length >= 8
    ) {
      const relay = raw.relay;
      const relayOk =
        relay &&
        typeof relay.enabled === "boolean" &&
        typeof relay.room === "string" &&
        typeof relay.hostKey === "string" &&
        typeof relay.secret === "string";
      return { enabled: raw.enabled, token: raw.token, ...(relayOk ? { relay } : {}) };
    }
  } catch {}
  return { enabled: false, token: newToken() };
}

export function savePairing(next: PairingFile) {
  writeFileSync(pairingPath(), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  // Holds secrets: only this user may read it (also fixes files written before this).
  try {
    chmodSync(pairingPath(), 0o600);
  } catch {}
}

/** IPv4 addresses on non-internal interfaces (Wi‑Fi / Ethernet). */
export function lanHosts(): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (!list) continue;
    // VPN, Docker and VM adapters aren't reachable from a phone; the QR would point at them.
    if (/^(utun|awdl|llw|bridge|docker|veth|vmnet|vboxnet|tun|tap|lo)/.test(name)) continue;
    for (const info of list) {
      if (info.internal || info.family !== "IPv4") continue;
      out.push(info.address);
    }
  }
  return out;
}

/** True for 100.64.0.0/10, the range Tailscale gives each device on your tailnet. */
export function isTailnetAddress(ip: string): boolean {
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(ip);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

/**
 * This machine's Tailscale address. A phone on the same tailnet reaches the Mac through it from
 * anywhere; everyone else can't route to it at all. (Kept out of lanHosts: that list is also
 * what the LAN scan sweeps.)
 */
export function tailnetHosts(): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (!list || !/^(utun|tailscale)/.test(name)) continue;
    for (const info of list)
      if (!info.internal && info.family === "IPv4" && isTailnetAddress(info.address))
        out.push(info.address);
  }
  return out;
}

/** Every address the phone should try: Wi‑Fi first, then Tailscale. */
export function pairingHosts(): string[] {
  return [...lanHosts(), ...tailnetHosts()];
}

export function pairUrl(
  host: string,
  port: number,
  token: string,
  name?: string,
  relay?: { room: string; secret: string },
) {
  // `host` may list several addresses (comma separated); the phone tries each.
  const q = new URLSearchParams({ host, port: String(port), token });
  if (name) q.set("name", name);
  if (relay) {
    q.set("relay", relay.room);
    q.set("key", relay.secret);
  }
  return `rigcode://pair?${q}`;
}

export function pairingStatus(port: number, includeSecret: boolean): PairingStatus {
  const file = loadPairing();
  const hosts = pairingHosts();
  const bind = file.enabled ? "lan" : "loopback";
  const primary = hosts[0];
  return {
    enabled: file.enabled,
    token: includeSecret ? file.token : undefined,
    port,
    hosts,
    pairUrl:
      includeSecret && file.enabled && primary
        ? pairUrl(
            hosts.join(","),
            port,
            file.token,
            hostname().replace(/\.local$/, ""),
            file.relay?.enabled ? file.relay : undefined,
          )
        : undefined,
    bind,
    relay: file.relay
      ? {
          enabled: file.relay.enabled,
          connected: relayConnected(),
          keepAwake: file.relay.keepAwake ?? true,
          // Phones keep these to reach the computer away from home, so every signed-in
          // client gets them (the pairing token above is only for this computer's window).
          ...(file.relay.enabled ? { room: file.relay.room, secret: file.relay.secret } : {}),
        }
      : { enabled: false, connected: false, keepAwake: true },
  };
}

/** Ensure a pairing.json exists so restarts keep a stable token. */
export function ensurePairingFile() {
  if (existsSync(pairingPath())) return loadPairing();
  const fresh = loadPairing();
  savePairing(fresh);
  return fresh;
}

export function setPairingEnabled(enabled: boolean): PairingFile {
  const cur = loadPairing();
  const next = { ...cur, enabled };
  savePairing(next);
  return next;
}

export function setRelayEnabled(enabled: boolean): PairingFile {
  const cur = loadPairing();
  const next = { ...cur, relay: cur.relay ? { ...cur.relay, enabled } : newRelayConfig(enabled) };
  savePairing(next);
  return next;
}

export function setRelayKeepAwake(keepAwake: boolean): PairingFile {
  const cur = loadPairing();
  const next = {
    ...cur,
    relay: { ...(cur.relay ?? newRelayConfig(false)), keepAwake },
  };
  savePairing(next);
  return next;
}

/** New pairing code and new relay keys: every phone has to pair again. */
export function rotatePairingToken(): PairingFile {
  const cur = loadPairing();
  const next = {
    ...cur,
    token: newToken(),
    ...(cur.relay
      ? { relay: { ...newRelayConfig(cur.relay.enabled), keepAwake: cur.relay.keepAwake } }
      : {}),
  };
  savePairing(next);
  return next;
}

/** Bind address for the HTTP/WS server based on pairing. */
export function listenHost(): string {
  return loadPairing().enabled ? "0.0.0.0" : "127.0.0.1";
}
