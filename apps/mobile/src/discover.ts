import * as Crypto from "expo-crypto";
import * as Network from "expo-network";
import type { DiscoverInfo } from "./types";

const DEFAULT_PORT = 4580;
const PROBE_MS = 350;

/**
 * Addresses to try, nearest first: the phone's own /24 (routers' favourite numbers first), then
 * the other /24s of the /20 around it, outward. Office and campus Wi‑Fi often hands out /21 or
 * /22 ranges, so a Mac on 10.0.58.x and a phone on 10.0.60.x are on the same network.
 * (Android doesn't tell apps the netmask, so the /20 is a guess that covers /21–/24.)
 */
export function subnetHosts(ip: string): string[][] {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return [];
  const [a, b, c] = parts as [number, number, number, number];
  const own: number[] = [1, 2, 50, 100, 150, 200];
  for (let last = 1; last <= 254; last++) if (!own.includes(last)) own.push(last);
  const block = (third: number, lasts: number[]) =>
    lasts.map((last) => `${a}.${b}.${third}.${last}`).filter((h) => h !== ip);
  const all = Array.from({ length: 254 }, (_, i) => i + 1);
  const base = c & ~15;
  const others: number[] = [];
  for (let step = 1; step < 16; step++)
    for (const third of [c - step, c + step])
      if (third >= base && third < base + 16 && !others.includes(third)) others.push(third);
  // 192.168.x.y home networks are almost always /24; don't sweep 4,000 addresses there.
  const wide = !(a === 192 && b === 168);
  return [block(c, own), ...(wide ? others.map((t) => block(t, all)) : [])];
}

async function probe(host: string, port: number): Promise<DiscoverInfo | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_MS);
  try {
    const res = await fetch(`http://${host}:${port}/__rig/discover`, {
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as DiscoverInfo;
    if (data?.app !== "rigcode") return null;
    return { ...data, port: data.port || port };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a computer on the Wi‑Fi is signed into this account. Rig 1.5 and later don't name the
 * account to anyone who asks: they send a salted hash of it, which only a phone that knows the id
 * can check (older ones sent the id itself).
 */
async function sameAccount(info: DiscoverInfo, accountUserId: string): Promise<boolean> {
  if (info.accountMatch?.salt && info.accountMatch.hash) {
    const hash = await Crypto.digestStringAsync(
      Crypto.CryptoDigestAlgorithm.SHA256,
      `${info.accountMatch.salt}:${accountUserId}`,
      { encoding: Crypto.CryptoEncoding.HEX },
    ).catch(() => "");
    return !!hash && hash.toLowerCase() === info.accountMatch.hash.toLowerCase();
  }
  return !!info.accountUserId && info.accountUserId === accountUserId;
}

/**
 * Scan the local /24 for a Rig desktop linked to `accountUserId`.
 * Returns the first match (host + discover payload).
 */
export async function findDesktopForAccount(
  accountUserId: string,
  opts?: { port?: number; onProgress?: (msg: string) => void },
): Promise<{ host: string; info: DiscoverInfo } | null> {
  const port = opts?.port ?? DEFAULT_PORT;
  const ip = await Network.getIpAddressAsync().catch(() => null);
  if (!ip || ip === "0.0.0.0") {
    opts?.onProgress?.("Couldn't read this phone's Wi‑Fi address.");
    return null;
  }
  const blocks = subnetHosts(ip);
  for (let n = 0; n < blocks.length; n++) {
    const hosts = blocks[n]!;
    opts?.onProgress?.(
      n === 0 ? `Scanning ${ip.replace(/\.\d+$/, ".*")}…` : "Looking further on this network…",
    );
    // Small batches for the phone's own block so the first hit comes fast; bigger ones after.
    const batch = n === 0 ? 24 : 64;
    for (let i = 0; i < hosts.length; i += batch) {
      const slice = hosts.slice(i, i + batch);
      const results = await Promise.all(slice.map((h) => probe(h, port)));
      for (let j = 0; j < results.length; j++) {
        const info = results[j];
        if (!info?.pairingEnabled) continue;
        if (await sameAccount(info, accountUserId)) {
          opts?.onProgress?.(`Found ${info.name}`);
          return { host: slice[j]!, info };
        }
      }
    }
  }
  return null;
}
