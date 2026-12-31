#!/usr/bin/env node
// Signs the update feed (latest.json) so the desktop app can tell it came from Rig's release key.
//
//   RIG_UPDATE_SIGNING_KEY=… node scripts/update-sign.mjs apps/desktop/release/latest.json
//   RIG_UPDATE_SIGNING_KEY=… node scripts/update-sign.mjs --check
//
// Writes latest.json.sig next to the file: the base64 Ed25519 signature of its exact bytes (see
// apps/desktop/src/feed.ts). RIG_UPDATE_SIGNING_KEY is the private key from
// scripts/update-key.mjs: base64 PKCS#8 DER, a PEM, or the raw 32-byte seed in base64.
// Refuses to sign when the key is missing or isn't the one the app has pinned, so a release can't
// ship a feed (or an app) that updates would then fail on. scripts/release.mjs and the attach
// scripts call signFeed() before every latest.json upload.
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FEED_TS = join(root, "apps/desktop/src/feed.ts");
// PKCS#8 wrapper for a raw Ed25519 seed (RFC 8410).
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** The private key from RIG_UPDATE_SIGNING_KEY (or `value`). Throws with a plain message. */
export function loadSigningKey(value = process.env.RIG_UPDATE_SIGNING_KEY) {
  const text = value?.trim();
  if (!text)
    throw new Error(
      "RIG_UPDATE_SIGNING_KEY isn't set. Releases must sign latest.json (see scripts/update-key.mjs).",
    );
  let key;
  try {
    if (text.includes("BEGIN")) key = createPrivateKey(text);
    else {
      const der = Buffer.from(text, "base64");
      key = createPrivateKey({
        key: der.length === 32 ? Buffer.concat([PKCS8_PREFIX, der]) : der,
        format: "der",
        type: "pkcs8",
      });
    }
  } catch {
    throw new Error("RIG_UPDATE_SIGNING_KEY isn't a valid private key.");
  }
  if (key.asymmetricKeyType !== "ed25519")
    throw new Error("RIG_UPDATE_SIGNING_KEY must be an Ed25519 key.");
  return key;
}

/** The raw 32-byte public key, base64, the way apps/desktop/src/feed.ts pins it. */
export function rawPublicKey(privateKey) {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  return Buffer.from(jwk.x, "base64url").toString("base64");
}

/** The public key pinned in apps/desktop/src/feed.ts. */
export function pinnedPublicKey() {
  const m = readFileSync(FEED_TS, "utf8").match(/export const UPDATE_PUBLIC_KEY = "([^"]*)"/);
  if (!m) throw new Error(`Couldn't find UPDATE_PUBLIC_KEY in ${FEED_TS}`);
  return m[1];
}

/** The signing key, checked against the pinned public key. */
export function releaseKey() {
  const key = loadSigningKey();
  const pinned = pinnedPublicKey();
  const mine = rawPublicKey(key);
  if (pinned !== mine)
    throw new Error(
      `apps/desktop/src/feed.ts pins ${pinned}, but RIG_UPDATE_SIGNING_KEY's public key is ${mine}. Put that in UPDATE_PUBLIC_KEY (or use the right key) before releasing.`,
    );
  return key;
}

/** Signs `path` (latest.json) into `path.sig`. Returns the .sig path. */
export function signFeed(path, key = releaseKey()) {
  const signature = sign(null, readFileSync(path), key).toString("base64");
  writeFileSync(`${path}.sig`, `${signature}\n`);
  return `${path}.sig`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const arg = process.argv[2];
    if (!arg) throw new Error("Usage: node scripts/update-sign.mjs <latest.json> | --check");
    const key = releaseKey();
    if (arg === "--check") console.log(`✔ Update signing key matches ${pinnedPublicKey()}`);
    else console.log(`✔ Signed ${signFeed(resolve(arg), key)}`);
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
}
