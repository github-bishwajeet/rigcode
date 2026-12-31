#!/usr/bin/env node
import { execFileSync } from "node:child_process";
/**
 * Upload a Windows desktop zip into an existing Rig GitHub release and refresh latest.json.
 *
 *   RIG_PLATFORM=win32 RIG_ARCH=x64 bun run --cwd apps/desktop package
 *   node scripts/attach-windows-release.mjs --zip apps/desktop/release/Rig-windows-x64.zip
 *
 * Asset name stays stable (`Rig-windows-x64.zip`) so jeetstack.com/rig can use
 * /releases/latest/download/….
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

const zip = flag("--zip") ?? join(releaseDir, "Rig-windows-x64.zip");
const tagFlag = rawFlag("--tag");
const arch = rawFlag("--arch") ?? "x64";

if (!existsSync(zip)) {
  console.error(
    `Missing ${zip}. Build with: RIG_PLATFORM=win32 RIG_ARCH=${arch} bun run --cwd apps/desktop package`,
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
const tag = tagFlag ?? `v${version}`;
const base = `https://github.com/${REPO}/releases/download/${tag}`;
const assetName = `Rig-windows-${arch}.zip`;
const dest = join(releaseDir, assetName);
copyFileSync(zip, dest);

const size = statSync(dest).size;
const sha256 = createHash("sha256").update(readFileSync(dest)).digest("hex");
manifest.windows = {
  version,
  url: `${base}/${assetName}`,
  sha256,
  size,
  arch,
};
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
// The desktop app only trusts a signed feed (scripts/update-sign.mjs).
const signature = signFeed(manifestPath, signingKey);

console.log(`  windows  ${(size / 1e6).toFixed(1)} MB  sha256 ${sha256.slice(0, 12)}…`);
// The zip first, then the feed and its signature, so the feed never points at a missing file.
execFileSync("gh", ["release", "upload", tag, dest, "--repo", REPO, "--clobber"], {
  stdio: "inherit",
});
execFileSync(
  "gh",
  ["release", "upload", tag, manifestPath, signature, "--repo", REPO, "--clobber"],
  { stdio: "inherit" },
);
console.log(`✔ Uploaded ${assetName} to ${tag} and refreshed latest.json`);
