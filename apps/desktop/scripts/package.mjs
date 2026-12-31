// Builds a standalone desktop app: release/Rig-<platform>-<arch>/…
//   macOS → Rig.app + .dmg + latest.json packs
//   Windows → folder + Rig-windows-<arch>.zip (cross-build with RIG_PLATFORM=win32 RIG_ARCH=x64)
//
//   stage/
//     main.cjs, preload.cjs        Electron main process
//     server/index.mjs             Rig server + Agent SDK, bundled into one file
//     server/node_modules/node-pty the terminal's native PTY (prebuilt, target platform)
//     web/                         built UI
//     runtime.json                 the Claude binary to download on first launch (not shipped:
//                                  it's half the app's size; see apps/desktop/src/runtime.ts)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FuseV1Options, FuseVersion, flipFuses } from "@electron/fuses";
import { packager } from "@electron/packager";
import { build } from "esbuild";
import { buildPacks } from "./packs.mjs";

const FIRST_LAUNCH_NOTE = `Installing Rig

1. Drag Rig onto the Applications folder in this window.
2. Open Rig from Applications.

If macOS says it "could not verify" Rig

Rig isn't notarized by Apple yet, so macOS stops the first launch. To let it in once:

1. Click Done on the warning.
2. Open System Settings, then Privacy & Security.
3. Scroll down to Security and click Open Anyway next to the Rig message.
4. Confirm with your password. Rig opens and its setup guide takes it from there.

Or skip the warning: paste this in Terminal instead of using this disk image.

  curl -fsSL https://raw.githubusercontent.com/github-bishwajeet/rigcode/main/scripts/install-mac.sh | sh
`;

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, "..");
const root = resolve(desktopDir, "../..");
const serverDir = join(root, "apps/server");
const webDir = join(root, "apps/web");
const stage = join(desktopDir, "stage");
const release = join(desktopDir, "release");
// Cross-package from Mac: RIG_PLATFORM=win32 RIG_ARCH=x64 bun run package
const platform = process.env.RIG_PLATFORM || process.platform;
const arch = process.env.RIG_ARCH || process.arch;
const cross = platform !== process.platform || arch !== process.arch;
const claudeBinName = platform === "win32" ? "claude.exe" : "claude";

const pkg = JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8"));
const electronVersion = JSON.parse(
  readFileSync(join(desktopDir, "node_modules/electron/package.json"), "utf8"),
).version;

const step = (s) => console.log(`\n▸ ${s}`);
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit" });

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
if (!cross) {
  rmSync(release, { recursive: true, force: true });
}
mkdirSync(release, { recursive: true });

step("Building web UI");
run("bun", ["run", "build"], webDir);
cpSync(join(webDir, "dist"), join(stage, "web"), { recursive: true });

step("Bundling server");
await build({
  entryPoints: [join(serverDir, "src/index.ts")],
  outfile: join(stage, "server/index.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // Some bundled deps are CommonJS and call require(); give ESM a require().
  banner: {
    js: 'import { createRequire as __rigRequire } from "node:module"; const require = __rigRequire(import.meta.url);',
  },
  // Native: loaded from server/node_modules (copied below), not bundled.
  external: ["node-pty"],
  logLevel: "warning",
});

// The terminal's PTY. Only what this platform needs: the JS, and its N-API prebuild (works in
// Electron without rebuilding) plus spawn-helper, which must stay executable.
{
  const src = realpathSync(join(serverDir, "node_modules/node-pty"));
  const dest = join(stage, "server/node_modules/node-pty");
  mkdirSync(dest, { recursive: true });
  cpSync(join(src, "package.json"), join(dest, "package.json"));
  cpSync(join(src, "lib"), join(dest, "lib"), { recursive: true });
  const prebuild = `prebuilds/${platform}-${arch}`;
  cpSync(join(src, prebuild), join(dest, prebuild), { recursive: true });
  if (platform !== "win32") chmodSync(join(dest, prebuild, "spawn-helper"), 0o755);
}

step("Bundling Electron main + preload");
run("node", ["scripts/build.mjs", stage], desktopDir);

// Writing help's native helper (src/writer.ts): built for macOS, a script for Windows.
mkdirSync(join(stage, "native"), { recursive: true });
if (platform === "darwin") {
  step("Building the writing help helper");
  const target = `${arch === "x64" ? "x86_64" : "arm64"}-apple-macos12`;
  run(
    "swiftc",
    ["-O", "-target", target, "native/writer-mac.swift", "-o", join(stage, "native/writer-mac")],
    desktopDir,
  );
  // Where this Mac is, for the Events tab (src/location.ts). An app bundle: macOS only gives
  // location access to apps. Signed along with Rig.app (codesign --deep).
  const locApp = join(stage, "native/Rig Location.app/Contents");
  mkdirSync(join(locApp, "MacOS"), { recursive: true });
  cpSync(join(desktopDir, "native/location-mac.plist"), join(locApp, "Info.plist"));
  run(
    "swiftc",
    [
      "-O",
      "-target",
      target,
      "native/location-mac.swift",
      "-o",
      join(locApp, "MacOS/location-mac"),
    ],
    desktopDir,
  );
} else if (platform === "win32") {
  cpSync(join(desktopDir, "native/writer-win.ps1"), join(stage, "native/writer-win.ps1"));
  cpSync(join(desktopDir, "native/location-win.ps1"), join(stage, "native/location-win.ps1"));
}

step(`Preparing the Claude binary for ${platform}-${arch}${cross ? " (cross)" : ""}`);
const sdkName = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
const cacheDir = join(desktopDir, ".cache");
mkdirSync(cacheDir, { recursive: true });
const binaryPkgDir = resolveClaudeSdkDir(sdkName, cacheDir);
const claudeVersion = JSON.parse(readFileSync(join(binaryPkgDir, "package.json"), "utf8")).version;
const claudeBin = join(binaryPkgDir, claudeBinName);
if (!existsSync(claudeBin)) throw new Error(`Missing ${claudeBin} in ${sdkName}`);
const claudeSha = createHash("sha256").update(readFileSync(claudeBin)).digest("hex");
// xz makes it about a third smaller than npm's gzip. Slow (a minute), so it's cached by hash.
// Windows extracts with its built-in tar.exe (apps/desktop/src/runtime.ts), which reads gzip but
// not xz, so the Windows archive is a .tar.gz.
const useXz = platform !== "win32";
const claudeArchiveName = `rig-claude-${claudeVersion}-${platform}-${arch}.tar.${useXz ? "xz" : "gz"}`;
const cachedArchive = join(cacheDir, `${claudeSha.slice(0, 16)}-${claudeArchiveName}`);
if (!existsSync(cachedArchive)) {
  console.log(`  compressing${useXz ? " (about a minute)" : ""}…`);
  execFileSync(
    "tar",
    [
      useXz ? "-cJf" : "-czf",
      `${cachedArchive}.tmp`,
      "--no-mac-metadata",
      ...(useXz ? ["--options", "xz:compression-level=9,xz:threads=0"] : []),
      "-C",
      binaryPkgDir,
      claudeBinName,
    ],
    { env: { ...process.env, COPYFILE_DISABLE: "1" } },
  );
  execFileSync("mv", [`${cachedArchive}.tmp`, cachedArchive]);
}
const runtimeSpec = {
  claude: {
    version: claudeVersion,
    sha256: claudeSha,
    size: readFileSync(claudeBin).length,
    // Either way the binary must match the sha256 above, so a source can only fail, never swap it.
    sources: [
      {
        // Anthropic's own npm package: the binary straight from its publisher.
        url: `https://registry.npmjs.org/${sdkName}/-/${sdkName.split("/")[1]}-${claudeVersion}.tgz`,
        path: `package/${claudeBinName}`,
      },
      {
        // Fallback for networks that block the npm registry: the same binary, published once
        // per Claude version by scripts/release.mjs in its own release.
        url: `https://github.com/github-bishwajeet/rigcode/releases/download/claude-${claudeVersion}/${claudeArchiveName}`,
        path: claudeBinName,
        size: readFileSync(cachedArchive).length,
      },
    ],
  },
};
writeFileSync(join(stage, "runtime.json"), `${JSON.stringify(runtimeSpec, null, 2)}\n`);

writeFileSync(
  join(stage, "package.json"),
  JSON.stringify(
    {
      name: "rig",
      productName: "Rig",
      version: pkg.version,
      main: "main.cjs",
      private: true,
      // Required by @electron/packager for Windows file version metadata.
      author: "jeetstack",
      description: "Rig — coding agents with a window",
    },
    null,
    2,
  ),
);

let icon;
if (platform === "darwin") {
  step("Generating app icon");
  icon = makeMacIcon(join(desktopDir, "icon.png"), join(desktopDir, "build"));
}

step(`Packaging with Electron ${electronVersion} (${platform}-${arch})`);
const packOut = join(release, `_pack-${platform}-${arch}`);
rmSync(packOut, { recursive: true, force: true });
const [outDir] = await packager({
  dir: stage,
  out: packOut,
  name: "Rig",
  executableName: "Rig",
  appBundleId: "dev.rigcode.app",
  appCategoryType: "public.app-category.developer-tools",
  appVersion: pkg.version,
  electronVersion,
  platform,
  arch,
  icon,
  asar: false, // the server and web files are read straight from disk
  prune: false, // stage/ already contains exactly what we need
  overwrite: true,
  derefSymlinks: true,
  quiet: true,
  protocols: [{ name: "Rig", schemes: ["rigcode"] }],
  // macOS only asks for location access (the News page's Events, when you allow it) if the app
  // says what it's for.
  extendInfo: {
    NSLocationUsageDescription: "Rig shows upcoming events near you on the News page.",
    NSLocationWhenInUseUsageDescription: "Rig shows upcoming events near you on the News page.",
  },
});

// Electron's fuses, flipped in the binary before it's signed (macOS) or zipped (Windows).
// Asar stays off (so EmbeddedAsarIntegrityValidation and OnlyLoadAppFromAsar do too): the server,
// node-pty's spawn-helper and the native helpers run straight from disk, the self-updater swaps
// individual files (src/updater.ts), and with only an ad-hoc signature the asar hash in Info.plist
// can be recomputed by anyone who can write to the app anyway. Revisit with a Developer ID.
step("Setting Electron fuses");
await flipFuses(platform === "darwin" ? join(outDir, "Rig.app") : join(outDir, "Rig.exe"), {
  version: FuseVersion.V1,
  // Nothing may run scripts as Rig (and borrow its macOS permissions): the server runs in a
  // utility process instead of `ELECTRON_RUN_AS_NODE=1 Rig server.mjs`.
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  // Windows encrypts cookies with DPAPI, silently. On macOS the key lives in the Keychain, and
  // with only an ad-hoc signature every update looks like a new app, so macOS would ask for the
  // password after each one. Turn it on for macOS together with Developer ID signing; it can't
  // be turned off again afterwards without losing the saved sign-in.
  [FuseV1Options.EnableCookieEncryption]: platform !== "darwin",
  // Rig never loads file:// pages.
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  // macOS is signed again below; the Windows build isn't signed.
  resetAdHocDarwinSignature: false,
});

const base = `https://github.com/github-bishwajeet/rigcode/releases/download/v${pkg.version}`;
mkdirSync(join(release, "runtime"), { recursive: true });
cpSync(cachedArchive, join(release, "runtime", claudeArchiveName));
writeFileSync(
  join(release, "runtime", `${platform}-${arch}-runtime.json`),
  `${JSON.stringify(runtimeSpec, null, 2)}\n`,
);

if (platform === "darwin") {
  step("Signing (ad-hoc) and creating DMG");
  const appPath = join(outDir, "Rig.app");
  const stableApp = join(release, `Rig-darwin-${arch}`);
  rmSync(stableApp, { recursive: true, force: true });
  mkdirSync(stableApp, { recursive: true });
  run("ditto", [appPath, join(stableApp, "Rig.app")]);
  // Ad-hoc signature so macOS on Apple Silicon will run it; not notarized.
  run("codesign", ["--force", "--deep", "--sign", "-", join(stableApp, "Rig.app")]);
  const dmg = join(release, `Rig-${pkg.version}-${arch}.dmg`);
  // The disk image window: the app, a shortcut to drag it onto, and first launch help. macOS
  // blocks a browser-downloaded app before it runs, so this note is the only help Rig can give.
  const dmgDir = join(release, "dmg");
  rmSync(dmgDir, { recursive: true, force: true });
  mkdirSync(dmgDir, { recursive: true });
  run("ditto", [join(stableApp, "Rig.app"), join(dmgDir, "Rig.app")]);
  symlinkSync("/Applications", join(dmgDir, "Applications"));
  writeFileSync(join(dmgDir, "If Rig won't open.txt"), FIRST_LAUNCH_NOTE);
  run("hdiutil", [
    "create",
    "-volname",
    "Rig",
    "-srcfolder",
    dmgDir,
    "-ov",
    "-format",
    // LZMA: about 30% smaller than the default zlib; opens on macOS 10.15 and later.
    "ULMO",
    "-quiet",
    dmg,
  ]);
  rmSync(dmgDir, { recursive: true, force: true });
  // The updater's feed, uploaded with the release by scripts/release.mjs. The DMG (published as
  // Rig-macOS-<arch>.dmg) is the fallback; normally the updater fetches only the packs that changed.
  step("Building update packs");
  const bytes = readFileSync(dmg);
  const { files, packs } = buildPacks(join(stableApp, "Rig.app"), join(release, "packs"));
  for (const p of packs)
    console.log(`  ${p.name.padEnd(9)} ${(p.size / 1e6).toFixed(1).padStart(6)} MB  ${p.file}`);
  // Windows sits on the same channel (attach it by packaging for win32 afterwards).
  const previous = existsSync(join(release, "latest.json"))
    ? JSON.parse(readFileSync(join(release, "latest.json"), "utf8"))
    : {};
  const manifest = {
    version: pkg.version,
    url: `${base}/Rig-macOS-${arch}.dmg`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    packs: packs.map((p) => ({ ...p, url: `${base}/${p.file}` })),
    files,
    // Phone builds are only listed once they're actually attached (release.mjs --android, or
    // scripts/attach-mobile-release.mjs); until then release.mjs carries over the previous ones.
    ...(previous.mobile ? { mobile: previous.mobile } : {}),
    windows: previous.windows,
  };
  writeFileSync(join(release, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(
    join(release, "runtime", "runtime.json"),
    `${JSON.stringify(runtimeSpec, null, 2)}\n`,
  );
  rmSync(packOut, { recursive: true, force: true });
  console.log(
    `\n✔ App: ${join(stableApp, "Rig.app")}\n✔ DMG: ${dmg}\n✔ Feed: ${join(release, "latest.json")}`,
  );
} else if (platform === "win32") {
  step("Creating Windows zip");
  const folderName = `Rig-win32-${arch}`;
  const stableDir = join(release, folderName);
  rmSync(stableDir, { recursive: true, force: true });
  run("ditto", [outDir, stableDir]);
  const zipName = `Rig-windows-${arch}.zip`;
  const zipPath = join(release, zipName);
  rmSync(zipPath, { force: true });
  // ditto zip keeps a single top-level folder Windows users can extract.
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", stableDir, zipPath]);
  const bytes = readFileSync(zipPath);
  const win = {
    version: pkg.version,
    url: `${base}/${zipName}`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    arch,
  };
  const manifestPath = join(release, "latest.json");
  const manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8"))
    : { version: pkg.version };
  manifest.windows = win;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  rmSync(packOut, { recursive: true, force: true });
  console.log(`\n✔ App: ${stableDir}\n✔ Zip: ${zipPath}\n✔ Feed: ${manifestPath}`);
} else {
  console.log(`\n✔ App: ${outDir}`);
}

/** Resolve Claude SDK binary package locally, or npm-pack it into cache for cross-builds. */
function resolveClaudeSdkDir(sdkName, cacheDir) {
  try {
    const serverRequire = createRequire(
      join(realpathSync(join(serverDir, "node_modules/@anthropic-ai/claude-agent-sdk")), "sdk.mjs"),
    );
    return realpathSync(dirname(serverRequire.resolve(`${sdkName}/package.json`)));
  } catch {
    // Cross-build: host machine doesn't have the target OS optional dependency.
  }
  // The binary must match the SDK the server talks to, not whatever npm has as latest.
  const sdkVersion = JSON.parse(
    readFileSync(
      join(serverDir, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"),
      "utf8",
    ),
  ).version;
  const safe = `${sdkName.replace(/[/@]/g, "_")}-${sdkVersion}`;
  const dest = join(cacheDir, "sdk", safe);
  if (existsSync(join(dest, "package.json"))) return dest;
  step(`Fetching ${sdkName}@${sdkVersion}`);
  const tmp = join(cacheDir, `sdk-pack-${safe}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  execFileSync("npm", ["pack", `${sdkName}@${sdkVersion}`, "--pack-destination", tmp], {
    cwd: tmp,
    stdio: "inherit",
  });
  const tgz = execFileSync("sh", ["-c", "ls *.tgz"], { cwd: tmp, encoding: "utf8" })
    .trim()
    .split("\n")[0];
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  execFileSync("tar", ["-xzf", join(tmp, tgz), "-C", dest, "--strip-components", "1"]);
  rmSync(tmp, { recursive: true, force: true });
  return dest;
}

// icon.png is icon-mac.svg rendered at 1024px by a browser. Quick Look draws its gradients too
// harshly, so re-render the PNG by hand whenever the SVG changes.
function makeMacIcon(png, buildDir) {
  const iconset = join(buildDir, "icon.iconset");
  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(iconset, { recursive: true });
  if (!existsSync(png)) return undefined;
  for (const size of [16, 32, 128, 256, 512]) {
    run("sips", [
      "-z",
      `${size}`,
      `${size}`,
      png,
      "--out",
      join(iconset, `icon_${size}x${size}.png`),
    ]);
    run("sips", [
      "-z",
      `${size * 2}`,
      `${size * 2}`,
      png,
      "--out",
      join(iconset, `icon_${size}x${size}@2x.png`),
    ]);
  }
  const icns = join(buildDir, "icon.icns");
  try {
    run("iconutil", ["-c", "icns", iconset, "-o", icns]);
  } catch (err) {
    // Some sandboxed / CI hosts reject iconutil even with a valid iconset.
    console.warn(
      `iconutil failed (${err instanceof Error ? err.message : err}); packaging with Electron's default icon.`,
    );
    return undefined;
  }
  return icns;
}
