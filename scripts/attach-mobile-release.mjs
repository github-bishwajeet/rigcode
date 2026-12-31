#!/usr/bin/env node
import { execFileSync } from "node:child_process";
/**
 * Upload mobile builds into an existing Rig GitHub release and refresh latest.json. Starts from
 * apps/desktop/release/latest.json, which scripts/release.mjs leaves as the published feed.
 * (scripts/release.mjs --android does the same in one step; the release workflow uses that.)
 *
 *   # After `eas build --platform android --profile production` (download the APK):
 *   node scripts/attach-mobile-release.mjs --android path/to/app.apk
 *   node scripts/attach-mobile-release.mjs --ios path/to/app.ipa
 *
 * Asset names stay stable (`Rig-android.apk`, `Rig-ios.ipa`) so jeetstack.com/rig
 * and the in-app updater can use /releases/latest/download/….
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseKey, signFeed } from "./update-sign.mjs";

const REPO = "github-bishwajeet/rigcode";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const releaseDir = join(root, "apps/desktop/release");

const args = process.argv.slice(2);
function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? resolve(args[i + 1] ?? "") : null;
}
function rawFlag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? "") : null;
}

const android = flag("--android");
const ios = flag("--ios");
const tagFlag = rawFlag("--tag"); // optional; default: latest release tag from latest.json

if (!android && !ios) {
  console.error(
    "Usage: node scripts/attach-mobile-release.mjs [--android app.apk] [--ios app.ipa] [--tag vX.Y.Z]",
  );
  process.exit(1);
}

const manifestPath = join(releaseDir, "latest.json");
if (!existsSync(manifestPath)) {
  console.error("Missing apps/desktop/release/latest.json — run bun run package:desktop first.");
  process.exit(1);
}

const signingKey = releaseKey();
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const version = manifest.version;
// Phones compare the feed's version with the one built into the app: they must be the same, or
// every phone is offered this "update" forever.
const appVersion = JSON.parse(readFileSync(join(root, "apps/mobile/app.json"), "utf8")).expo
  .version;
if (appVersion !== version) {
  console.error(`apps/mobile/app.json is ${appVersion} but the release is ${version}.`);
  process.exit(1);
}
const tag = tagFlag ?? `v${version}`;
const base = `https://github.com/${REPO}/releases/download/${tag}`;

manifest.mobile ??= {};

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const uploads = [];

if (android) {
  if (!existsSync(android)) throw new Error(`Missing ${android}`);
  const dest = join(releaseDir, "Rig-android.apk");
  copyFileSync(android, dest);
  const size = statSync(dest).size;
  const sha256 = hashFile(dest);
  manifest.mobile.android = {
    version,
    url: `${base}/Rig-android.apk`,
    sha256,
    size,
  };
  uploads.push(dest);
  console.log(`  android  ${(size / 1e6).toFixed(1)} MB  sha256 ${sha256.slice(0, 12)}…`);
}

if (ios) {
  if (!existsSync(ios)) throw new Error(`Missing ${ios}`);
  const dest = join(releaseDir, "Rig-ios.ipa");
  copyFileSync(ios, dest);
  const size = statSync(dest).size;
  const sha256 = hashFile(dest);
  manifest.mobile.ios = {
    version,
    url: `${base}/Rig-ios.ipa`,
    sha256,
    size,
  };
  uploads.push(dest);
  console.log(`  ios      ${(size / 1e6).toFixed(1)} MB  sha256 ${sha256.slice(0, 12)}…`);
}

writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

// The app files first, then latest.json, so the feed never points at a file that isn't up yet
// (gh uploads several files in parallel).
execFileSync("gh", ["release", "upload", tag, ...uploads, "--repo", REPO, "--clobber"], {
  stdio: "inherit",
});
// With its signature: the desktop app only trusts a signed feed (scripts/update-sign.mjs).
const signature = signFeed(manifestPath, signingKey);
execFileSync(
  "gh",
  ["release", "upload", tag, manifestPath, signature, "--repo", REPO, "--clobber"],
  { stdio: "inherit" },
);
console.log(`✔ Uploaded to ${tag} and refreshed latest.json`);
