#!/usr/bin/env node
// Publishes the build in apps/desktop/release as a GitHub release.
//
//   bun run package:desktop
//   node scripts/release.mjs --notes path/to/notes.md [--android Rig-android-X.Y.Z.apk] [--ios Rig.ipa]
//
// The Claude binary isn't in the app; it gets its own release once per Claude version (see below).
// Update packs that an earlier release already published (same id = same files) are reused from
// there, so only changed packs are uploaded and the updater downloads only those. Needs the `gh`
// CLI signed in with push access, and the version's tag (vX.Y.Z) pushed first.
//
// The release is built as a draft and published only once every file, then latest.json, is up, so
// the update feed never points at a file that isn't there. Running it again after a failure picks
// up where it stopped; a release that's already complete is left alone (apart from attaching a
// phone build it doesn't have yet). The final latest.json is written back to
// apps/desktop/release/latest.json, so scripts/attach-mobile-release.mjs starts from it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseKey, signFeed } from "./update-sign.mjs";

const REPO = "github-bishwajeet/rigcode";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const release = join(root, "apps/desktop/release");
const manifestPath = join(release, "latest.json");

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? resolve(args[i + 1] ?? "") : null;
};
const notes = flag("--notes");
if (!notes || !existsSync(notes)) {
  console.error(
    "Usage: node scripts/release.mjs --notes <notes.md> [--android <app.apk>] [--ios <app.ipa>]",
  );
  process.exit(1);
}
const phone = { android: flag("--android"), ios: flag("--ios") };
// Every latest.json this uploads is signed (latest.json.sig, see scripts/update-sign.mjs). Stop
// before publishing anything if the key is missing or isn't the one the app pins.
const signingKey = releaseKey();
const PHONE_ASSET = { android: "Rig-android.apk", ios: "Rig-ios.ipa" };

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const { version } = manifest;
const tag = `v${version}`;
const base = `https://github.com/${REPO}/releases/download/${tag}`;
const arch = process.arch;
const dmg = join(release, `Rig-${version}-${arch}.dmg`);
if (!existsSync(dmg)) throw new Error(`Missing ${dmg}. Run bun run package:desktop first.`);
for (const [kind, file] of Object.entries(phone)) {
  if (!file) continue;
  if (!existsSync(file)) throw new Error(`Missing ${file}`);
  // Phones compare the feed's version with the one built into the app (apps/mobile/app.json).
  const appVersion = JSON.parse(readFileSync(join(root, "apps/mobile/app.json"), "utf8")).expo
    .version;
  if (appVersion !== version)
    throw new Error(`apps/mobile/app.json is ${appVersion}, not ${version}; ${kind} would loop`);
}

/** -1, 0 or 1 for x.y.z versions (same as apps/desktop/src/updater.ts). */
function compareVersions(a, b) {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

const gh = (ghArgs) => execFileSync("gh", ghArgs, { stdio: "inherit" });
/** A release's asset names and draft flag, or null when it doesn't exist. */
function viewRelease(name) {
  try {
    const r = JSON.parse(
      execFileSync("gh", ["release", "view", name, "--repo", REPO, "--json", "assets,isDraft"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    return { names: new Set(r.assets.map((a) => a.name)), isDraft: !!r.isDraft };
  } catch {
    return null;
  }
}

/** Whether a published asset URL really downloads (following GitHub's redirect), and its size. */
async function assetExists(url, size) {
  try {
    const res = await fetch(url, { headers: { Range: "bytes=0-0" }, redirect: "follow" });
    await res.body?.cancel().catch(() => {});
    if (res.status !== 206 && res.status !== 200) return false;
    const total = Number(res.headers.get("content-range")?.split("/")[1]);
    return !size || !total || total === size;
  } catch {
    return false;
  }
}

async function fetchJson(url) {
  try {
    const res = await fetch(url, { headers: { "cache-control": "no-cache" } });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

const sha256File = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

// The newest published release before this one, and its feed (each release keeps its own
// latest.json). Refuse to publish an older version over a newer one.
// Only the fields used: the full list (notes, assets) outgrew execFileSync's output buffer.
const published = execFileSync(
  "gh",
  [
    "api",
    `repos/${REPO}/releases?per_page=100`,
    "--jq",
    ".[] | select((.draft or .prerelease) | not) | .tag_name",
  ],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
)
  .split("\n")
  .filter((t) => /^v\d+\.\d+\.\d+$/.test(t))
  .map((t) => t.slice(1));
const newer = published.find((v) => compareVersions(v, version) > 0);
if (newer) throw new Error(`Rig ${newer} is already released; ${version} would go backwards`);
let previous = null;
for (const v of published
  .filter((v) => compareVersions(v, version) < 0)
  .sort((a, b) => compareVersions(b, a))) {
  previous = await fetchJson(`https://github.com/${REPO}/releases/download/v${v}/latest.json`);
  if (previous) break;
}

const existing = viewRelease(tag);
const upload = join(release, "upload");
rmSync(upload, { recursive: true, force: true });
mkdirSync(upload);

/** The phone builds given on the command line: copied under their stable names, with feed entries. */
function attachedPhones() {
  const files = [];
  const entries = {};
  for (const [kind, file] of Object.entries(phone)) {
    if (!file) continue;
    const dest = join(upload, PHONE_ASSET[kind]);
    copyFileSync(file, dest);
    entries[kind] = {
      version,
      url: `${base}/${PHONE_ASSET[kind]}`,
      sha256: sha256File(dest),
      size: statSync(dest).size,
    };
    files.push(dest);
    console.log(`  ${kind.padEnd(9)} including ${PHONE_ASSET[kind]}`);
  }
  return { files, entries };
}

// Already complete (published with its feed): don't redo it. Only attach a phone build it lacks.
if (existing && !existing.isDraft && existing.names.has("latest.json")) {
  const live = await fetchJson(`${base}/latest.json`);
  if (!live) throw new Error(`${tag} is published but its latest.json can't be read`);
  const { files, entries } = attachedPhones();
  const missing = files.filter((f) => !existing.names.has(basename(f)));
  if (missing.length || !existing.names.has("latest.json.sig")) {
    if (missing.length) gh(["release", "upload", tag, ...missing, "--repo", REPO, "--clobber"]);
    live.mobile = { ...live.mobile, ...entries };
    const feed = join(upload, "latest.json");
    writeFileSync(feed, `${JSON.stringify(live, null, 2)}\n`);
    gh(["release", "upload", tag, feed, signFeed(feed, signingKey), "--repo", REPO, "--clobber"]);
  } else console.log(`Rig ${version} is already published and complete; nothing to do.`);
  writeFileSync(manifestPath, `${JSON.stringify(live, null, 2)}\n`);
  rmSync(upload, { recursive: true, force: true });
  process.exit(0);
}
if (existing) console.log(`  resuming ${tag} (${existing.isDraft ? "draft" : "incomplete"})`);

// The Claude binary the app downloads on first launch lives in its own release per Claude
// version (never marked latest, so the update feed keeps pointing at Rig). One archive per
// platform (runtime/<platform>-<arch>-runtime.json, written by package.mjs for each build).
// Published before the Rig release, so no published Rig can point at an archive that isn't there.
const runtimeDir = join(release, "runtime");
const runtimeAssets = new Map(); // tag -> Map(asset name -> file)
if (existsSync(runtimeDir)) {
  for (const name of readdirSync(runtimeDir).filter((n) => n.endsWith("runtime.json"))) {
    const { claude } = JSON.parse(readFileSync(join(runtimeDir, name), "utf8"));
    // The GitHub mirror (the fallback after Anthropic's npm package).
    const mirror = claude.sources.find((s) => s.url.includes(`/releases/download/claude-`));
    if (!mirror) continue;
    const asset = mirror.url.split("/").pop();
    const file = join(runtimeDir, asset);
    if (!existsSync(file)) throw new Error(`Missing ${file} (named in ${name})`);
    const t = `claude-${claude.version}`;
    if (!runtimeAssets.has(t)) runtimeAssets.set(t, new Map());
    runtimeAssets.get(t).set(asset, file);
  }
}
for (const [t, assets] of runtimeAssets) {
  const have = viewRelease(t);
  const missing = [...assets].filter(([a]) => !have?.names.has(a)).map(([, f]) => f);
  for (const a of assets.keys())
    console.log(`  claude    ${a} ${have?.names.has(a) ? "already published" : "new, uploading"}`);
  if (!missing.length) continue;
  gh(
    have
      ? ["release", "upload", t, ...missing, "--repo", REPO, "--clobber"]
      : [
          "release",
          "create",
          t,
          ...missing,
          "--repo",
          REPO,
          "--target",
          "main",
          "--latest=false",
          "--title",
          `Claude ${t.slice("claude-".length)} for Rig`,
          "--notes",
          "The Claude binary Rig downloads the first time it opens. Not a Rig release.",
        ],
  );
}

const files = [];

// Reuse a pack only if the copy the previous feed names can really be downloaded: a feed once
// pointed at packs that were never uploaded, and reusing those would carry the broken link on.
const packs = [];
for (const p of manifest.packs) {
  const old = previous?.packs?.find((o) => o.name === p.name && o.id === p.id);
  if (old && (await assetExists(old.url, old.size))) {
    console.log(`  ${p.name.padEnd(9)} unchanged, reusing ${old.url}`);
    // Same files, but a rebuilt archive differs byte for byte (tar and gzip timestamps), so the
    // hash and size must be the ones of the archive actually being downloaded.
    packs.push({ ...p, file: old.file, url: old.url, size: old.size, sha256: old.sha256 });
    continue;
  }
  if (old) console.log(`  ${p.name.padEnd(9)} unchanged, but ${old.url} is missing; uploading`);
  else console.log(`  ${p.name.padEnd(9)} new, uploading ${(p.size / 1e6).toFixed(1)} MB`);
  files.push(join(release, "packs", p.file));
  packs.push({ ...p, url: `${base}/${p.file}` });
}
manifest.packs = packs;

// The DMG is the full download (website button, Homebrew, first installs, updater fallback).
for (const name of [`Rig-macOS-${arch}.dmg`]) {
  copyFileSync(dmg, join(upload, name));
  files.push(join(upload, name));
}
// Optional Windows zip from a prior `RIG_PLATFORM=win32` package (or attach-windows-release.mjs).
for (const name of ["Rig-windows-x64.zip", "Rig-windows-arm64.zip"]) {
  const win = join(release, name);
  if (!existsSync(win)) continue;
  copyFileSync(win, join(upload, name));
  files.push(join(upload, name));
  console.log(`  windows   including ${name}`);
}
// The server on its own, for cloud computers (GitHub Codespaces) to download and run with Node.
const serverBundle = join(release, "..", "stage", "server", "index.mjs");
if (existsSync(serverBundle)) {
  copyFileSync(serverBundle, join(upload, "rig-server.mjs"));
  files.push(join(upload, "rig-server.mjs"));
  console.log("  server    including rig-server.mjs");
}

// Phone builds: the ones attached now, else ones already attached to this version (an earlier
// attach-mobile-release run), else the previous release's (still downloadable there). Only real
// attachments (they carry a sha256) are listed, so phones are never sent to a file that isn't there.
const phones = attachedPhones();
files.push(...phones.files);
const mobile = {};
for (const kind of ["android", "ios"]) {
  const entry =
    phones.entries[kind] ??
    [manifest.mobile?.[kind], previous?.mobile?.[kind]].find((e) => e?.sha256 && e.url);
  if (entry) mobile[kind] = entry;
}
if (Object.keys(mobile).length) manifest.mobile = mobile;
else delete manifest.mobile;

// latest.json goes up last, then the release is published.
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
copyFileSync(manifestPath, join(upload, "latest.json"));

const updateMb = manifest.packs
  .filter((p) => p.url.startsWith(`${base}/`))
  .reduce((n, p) => n + p.size / 1e6, 0);
console.log(
  `\nRig ${version}: updating from ${previous?.version ?? "an older version"} downloads about ${updateMb.toFixed(1)} MB`,
);

if (!existing) {
  gh([
    "release",
    "create",
    tag,
    ...files,
    "--repo",
    REPO,
    "--draft",
    "--verify-tag",
    "--title",
    `Rig ${version}`,
    "--notes-file",
    notes,
  ]);
} else {
  const missing = files.filter((f) => !existing.names.has(basename(f)));
  if (missing.length) gh(["release", "upload", tag, ...missing, "--repo", REPO, "--clobber"]);
  gh(["release", "edit", tag, "--repo", REPO, "--title", `Rig ${version}`, "--notes-file", notes]);
}
// The feed and its signature together; the release is still a draft, so no one sees one alone.
const feedSig = signFeed(join(upload, "latest.json"), signingKey);
copyFileSync(feedSig, `${manifestPath}.sig`);
gh(["release", "upload", tag, join(upload, "latest.json"), feedSig, "--repo", REPO, "--clobber"]);
gh(["release", "edit", tag, "--repo", REPO, "--draft=false", "--latest"]);
rmSync(upload, { recursive: true, force: true });
console.log(`✔ Published ${tag}`);
