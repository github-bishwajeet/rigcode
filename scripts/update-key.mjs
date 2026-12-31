#!/usr/bin/env node
// Makes the Ed25519 key pair that signs Rig's update feed. Run once, by the owner:
//
//   node scripts/update-key.mjs ~/somewhere-safe/rig-update-signing.key
//
// The private key (base64 PKCS#8 DER) goes to the file given, readable only by you; it is never
// written inside this repository. Then:
//   1. Save the file's contents as the RIG_UPDATE_SIGNING_KEY secret of the "release" environment.
//   2. Put the printed public key in UPDATE_PUBLIC_KEY in apps/desktop/src/feed.ts and release.
//   3. Keep a backup of the private key offline: losing it means a new key and a manual update.
//
// Given an existing key file instead (--print), it only prints that key's public half.
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSigningKey, rawPublicKey } from "./update-sign.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const print = args.includes("--print");
const target = args.find((a) => !a.startsWith("--"));
if (!target) {
  console.error("Usage: node scripts/update-key.mjs <private-key-file> [--print]");
  process.exit(1);
}
const path = resolve(target);

if (print) {
  console.log(rawPublicKey(loadSigningKey(readFileSync(path, "utf8"))));
  process.exit(0);
}

// Never into the repo, where it could be committed.
const dir = realpathSync(dirname(path));
const repo = realpathSync(root);
if (dir === repo || dir.startsWith(repo + sep)) {
  console.error("Write the private key outside the repository, e.g. ~/rig-update-signing.key");
  process.exit(1);
}
if (existsSync(path)) {
  console.error(`${path} already exists; not overwriting a key.`);
  process.exit(1);
}

const { privateKey } = generateKeyPairSync("ed25519");
const der = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
writeFileSync(path, `${der}\n`, { mode: 0o600, flag: "wx" });
console.log(`Private key written to ${path} (mode 600). Keep it secret and backed up.`);
console.log(
  `\nPublic key (UPDATE_PUBLIC_KEY in apps/desktop/src/feed.ts):\n\n  ${rawPublicKey(privateKey)}\n`,
);
