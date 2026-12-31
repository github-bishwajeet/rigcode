import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { posix } from "node:path";

/**
 * The update feed's signature check, kept apart from src/updater.ts (which needs Electron) so it
 * can be tested on its own.
 *
 * Every release publishes latest.json and latest.json.sig: an Ed25519 signature of latest.json's
 * exact bytes, base64, made by scripts/update-sign.mjs with the private key in the release
 * workflow's RIG_UPDATE_SIGNING_KEY secret. The app only trusts a feed this key signed, so a
 * changed release file (or a stolen GitHub token) can't push code to everyone's computer.
 * Older versions (1.4.0 and before) never fetch the .sig and keep reading latest.json as before.
 */

/**
 * The release key's public half: raw 32 bytes, base64. Print it with
 * `node scripts/update-key.mjs <private-key-file>`.
 *
 * The private half is the RIG_UPDATE_SIGNING_KEY secret of the "release" environment (and in
 * the owner's Keychain as "Rig update signing key"). scripts/update-sign.mjs reads this line and
 * refuses to publish a feed signed with any other key.
 */
export const UPDATE_PUBLIC_KEY = "v8jG87r8//wNlyBvCDtejl+/SwdZGhLLAA0+8Wd/9ps=";

/** The signature's URL: next to the feed. */
export const signatureUrl = (feed: string) => `${feed}.sig`;

/** An Ed25519 public key from its raw 32 bytes in base64, or null when it isn't one. */
export function publicKeyFrom(raw: string): KeyObject | null {
  const bytes = Buffer.from(raw.trim(), "base64");
  if (bytes.length !== 32) return null;
  try {
    return createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: bytes.toString("base64url") },
      format: "jwk",
    });
  } catch {
    return null;
  }
}

/** Whether `signature` (base64) is the key's signature of exactly these bytes. */
export function verifyFeed(body: Uint8Array, signature: string, publicKey = UPDATE_PUBLIC_KEY) {
  const key = publicKeyFrom(publicKey);
  if (!key) return false;
  const sig = Buffer.from(signature.trim(), "base64");
  if (sig.length !== 64) return false;
  try {
    return verify(null, body, key, sig);
  } catch {
    return false;
  }
}

/**
 * Whether a path from the feed stays inside the app bundle: relative, forward slashes, and no
 * empty, `.` or `..` parts. Checked before anything is joined onto the bundle or deleted.
 */
export function isSafeBundlePath(p: unknown): p is string {
  if (typeof p !== "string" || !p || p.length > 1024) return false;
  if (p.startsWith("/") || p.includes("\\") || p.includes("\0") || /^[A-Za-z]:/.test(p))
    return false;
  return p.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** Whether a symlink at `p` pointing to `target` stays inside the bundle. */
export function isSafeLinkTarget(p: string, target: unknown): target is string {
  if (typeof target !== "string" || !target || target.startsWith("/") || target.includes("\0"))
    return false;
  const resolved = posix.normalize(posix.join(posix.dirname(p), target));
  return resolved !== ".." && !resolved.startsWith("../") && !posix.isAbsolute(resolved);
}

/** A plain file name (a pack archive), so it can't point anywhere else in the download folder. */
export const isSafeFileName = (name: unknown): name is string =>
  typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(name);

/** x.y.z, so a version can be used as a folder name. */
export const isVersion = (v: unknown): v is string =>
  typeof v === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v);

export const isHttps = (url: unknown): url is string => {
  if (typeof url !== "string") return false;
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
};
